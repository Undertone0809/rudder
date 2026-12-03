use reqwest::{Client, Url, redirect::Policy};
use serde_json::Value;
use std::{env, fs::OpenOptions, io::Write, path::PathBuf, time::Duration};
use time::{Date, OffsetDateTime, Time, UtcOffset, format_description::well_known::Rfc3339};

const MAX_REPORT_BYTES: usize = 2 * 1024 * 1024;
const USAGE: &str = "Usage: pnpm analytics:report -- [--from ISO] [--to ISO] [--output PATH]";

type ReportResult<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct ReportArgs {
    from: Option<String>,
    to: Option<String>,
    output: Option<PathBuf>,
}

pub async fn run(args: &[String]) -> ReportResult<()> {
    let args = match args.split_first() {
        Some((separator, rest)) if separator == "--" => rest,
        _ => args,
    };
    let mut inputs = args.iter();
    let mut options = ReportArgs::default();
    while let Some(flag) = inputs.next() {
        match flag.as_str() {
            "--help" | "-h" => {
                eprintln!("{USAGE}");
                return Ok(());
            }
            "--from" | "--to" | "--output" => {
                let argument = inputs
                    .next()
                    .filter(|value| !value.is_empty() && !value.starts_with("--"))
                    .ok_or_else(|| format!("{flag} requires a value"))?;
                match flag.as_str() {
                    "--from" => options.from = Some(iso(argument, flag)?),
                    "--to" => options.to = Some(iso(argument, flag)?),
                    "--output" => options.output = Some(argument.into()),
                    _ => unreachable!(),
                }
            }
            _ => return Err(format!("Unknown argument: {flag}").into()),
        }
    }
    let setting = |name| {
        env::var(name)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let (Some(url), Some(secret)) = (
        setting("PRODUCT_ANALYTICS_REPORT_URL"),
        setting("PRODUCT_ANALYTICS_REPORT_SECRET"),
    ) else {
        return Err(
            "PRODUCT_ANALYTICS_REPORT_URL and PRODUCT_ANALYTICS_REPORT_SECRET are required".into(),
        );
    };
    let report = fetch(&url, &secret, &options).await?;
    let serialized = format!("{}\n", serde_json::to_string_pretty(&report)?);
    if let Some(path) = options.output {
        let mut flags = OpenOptions::new();
        flags.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            flags.mode(0o600);
        }
        let mut file = flags.open(&path)?;
        #[cfg(unix)]
        {
            use std::{fs::Permissions, os::unix::fs::PermissionsExt};
            file.set_permissions(Permissions::from_mode(0o600))?;
        }
        file.write_all(serialized.as_bytes())?;
        println!("Wrote aggregate report to {}", path.display());
    } else {
        print!("{serialized}");
    }
    Ok(())
}

fn iso(value: &str, name: &str) -> ReportResult<String> {
    let date_only = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]")?;
    let timestamp = OffsetDateTime::parse(value, &Rfc3339)
        .or_else(|_| {
            Date::parse(value, &date_only).map(|date| date.with_time(Time::MIDNIGHT).assume_utc())
        })
        .map_err(|_| format!("{name} must be an ISO timestamp"))?;
    let iso = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    )?;
    Ok(timestamp.to_offset(UtcOffset::UTC).format(&iso)?)
}

async fn fetch(url: &str, secret: &str, options: &ReportArgs) -> ReportResult<Value> {
    let mut endpoint = Url::parse(url)?;
    let loopback = matches!(
        endpoint.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]")
    );
    if endpoint.scheme() != "https" && !(endpoint.scheme() == "http" && loopback) {
        return Err("PRODUCT_ANALYTICS_REPORT_URL must use HTTPS outside local development".into());
    }
    if !endpoint.username().is_empty() || endpoint.password().is_some() {
        return Err("PRODUCT_ANALYTICS_REPORT_URL must not contain credentials".into());
    }
    for (name, overwrite) in [("from", &options.from), ("to", &options.to)] {
        if let Some(value) = overwrite {
            let pairs = endpoint
                .query_pairs()
                .into_owned()
                .filter(|(key, _)| key != name)
                .collect::<Vec<_>>();
            endpoint
                .query_pairs_mut()
                .clear()
                .extend_pairs(pairs)
                .append_pair(name, value);
        }
    }
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(30))
        .build()?;
    let mut response = client
        .get(endpoint)
        .header("accept", "application/json")
        .bearer_auth(secret)
        .send()
        .await
        .map_err(reqwest::Error::without_url)?;
    let status = response.status();
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(reqwest::Error::without_url)?
    {
        if body.len().saturating_add(chunk.len()) > MAX_REPORT_BYTES {
            return Err("Product analytics report exceeded the allowed size".into());
        }
        body.extend_from_slice(&chunk);
    }
    let body = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
    if !status.is_success() {
        let code = body["errorCode"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("http_{}", status.as_u16()));
        return Err(format!("Product analytics report failed: {code}").into());
    }
    if !valid_report(&body) {
        return Err("Product analytics report returned an invalid aggregate contract".into());
    }
    Ok(body)
}

type Shape<'a> = &'a [(&'a str, fn(&Value) -> bool)];

fn record(value: &Value, fields: Shape<'_>) -> bool {
    value.as_object().is_some_and(|entries| {
        entries.iter().all(|(key, value)| {
            fields
                .iter()
                .any(|(name, check)| key == name && check(value))
        })
    })
}

fn rows(value: &Value, fields: Shape<'_>) -> bool {
    value
        .as_array()
        .is_some_and(|rows| rows.iter().all(|row| record(row, fields)))
}

fn nullable_number(value: &Value) -> bool {
    value.is_null() || value.is_number()
}

fn creation_count(value: &Value) -> bool {
    record(
        value,
        &[
            ("count", nullable_number),
            ("status", |status| {
                matches!(
                    status.as_str(),
                    Some("not_observed" | "threshold_blocked" | "available")
                )
            }),
        ],
    )
}

fn valid_report(body: &Value) -> bool {
    if !["window", "metrics", "quality"]
        .iter()
        .all(|key| body.get(key).is_some())
    {
        return false;
    }
    record(
        body,
        &[
            ("window", |value| {
                record(
                    value,
                    &[
                        ("from", Value::is_string),
                        ("to", Value::is_string),
                        ("timezone", Value::is_string),
                    ],
                )
            }),
            ("metrics", |value| {
                record(
                    value,
                    &[
                        ("meaningfulActiveInstallations1d", Value::is_number),
                        ("meaningfulActiveInstallations7d", Value::is_number),
                        ("productiveInstallations7d", Value::is_number),
                        ("weeklyCompletedWorkLoops", Value::is_number),
                        ("meaningfulDau", Value::is_number),
                        ("productiveWau", Value::is_number),
                    ],
                )
            }),
            ("quality", |value| {
                record(
                    value,
                    &[
                        ("receivedBatchCount", Value::is_number),
                        ("acceptedEventCount", Value::is_number),
                        ("lateEventCount", Value::is_number),
                        ("duplicateEventCount", Value::is_number),
                        ("rejectedEventCount", Value::is_number),
                        ("aggregateRows", Value::is_number),
                    ],
                )
            }),
            ("privacy", |value| {
                record(
                    value,
                    &[("aggregateRows", |value| {
                        rows(
                            value,
                            &[
                                ("metricName", Value::is_string),
                                ("metricValue", Value::is_number),
                                ("contributingInstallations", Value::is_number),
                                ("privacyThreshold", Value::is_number),
                            ],
                        )
                    })],
                )
            }),
            ("coverage", |value| {
                record(
                    value,
                    &[
                        ("accountLinkedEventCount", Value::is_number),
                        ("anonymousEventCount", Value::is_number),
                    ],
                )
            }),
            ("dailyCreation", |value| {
                record(
                    value,
                    &[
                        ("privacyThreshold", Value::is_number),
                        ("days", |value| {
                            rows(
                                value,
                                &[
                                    ("day", Value::is_string),
                                    ("issuesCreated", creation_count),
                                    ("chatsCreated", creation_count),
                                ],
                            )
                        }),
                    ],
                )
            }),
            ("retention", |value| {
                rows(
                    value,
                    &[
                        ("cohortDay", Value::is_string),
                        ("eligibleInstallations", nullable_number),
                        ("meaningfulW1", nullable_number),
                        ("loopW1", nullable_number),
                        ("loopW4", nullable_number),
                        ("suppressed", Value::is_boolean),
                    ],
                )
            }),
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_daily_counts_but_refuses_unknown_or_raw_fields() {
        assert!(valid_report(
            &json!({"window": {"timezone": "UTC"}, "metrics": {}, "quality": {}, "dailyCreation": {"privacyThreshold": 10, "days": [{"day": "2026-08-03", "issuesCreated": {"count": null, "status": "threshold_blocked"}}]}})
        ));
        assert!(!valid_report(
            &json!({"window": {}, "metrics": {}, "quality": {}, "events": []})
        ));
        assert!(!valid_report(
            &json!({"window": {}, "metrics": {}, "quality": {}, "privacy": {"aggregateRows": [{"installationId": "private"}]}})
        ));
        assert!(!valid_report(&json!({"window": {}, "metrics": {}})));
    }

    #[test]
    fn normalizes_iso_dates_and_offsets() {
        assert_eq!(
            iso("2026-08-03", "--from").unwrap(),
            "2026-08-03T00:00:00.000Z"
        );
        assert_eq!(
            iso("2026-08-03T02:00:00+02:00", "--from").unwrap(),
            "2026-08-03T00:00:00.000Z"
        );
        assert!(iso("invalid", "--from").is_err());
    }
}
