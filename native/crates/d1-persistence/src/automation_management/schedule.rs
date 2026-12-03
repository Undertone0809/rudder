//! Literal five-field cron contract used by Automation management only. The
//! existing scheduler remains the sole dispatch owner. IANA rules come from
//! chrono-tz. ICU-only legacy names preserve the old Node scheduler contract.
use super::*;
use chrono::{DateTime, Datelike, Days, FixedOffset, NaiveDate, TimeZone, Timelike, Utc};
use std::collections::BTreeSet;
const SPECS: [(i64, i64, &str); 5] = [
    (0, 59, "minute"),
    (0, 23, "hour"),
    (1, 31, "day of month"),
    (1, 12, "month"),
    (0, 6, "day of week"),
];
fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}
pub(super) fn trim(s: &str) -> &str {
    s.trim_matches(space)
}
fn integer(s: &str) -> Option<i64> {
    let s = s.trim_start_matches(space);
    let bytes = s.as_bytes();
    let sign = if bytes.first() == Some(&b'-') { -1 } else { 1 };
    let start = usize::from(matches!(bytes.first().copied(), Some(b'-' | b'+')));
    let end = bytes[start..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count()
        + start;
    (end > start).then(|| {
        s[start..end]
            .parse::<i64>()
            .unwrap_or(i64::MAX)
            .saturating_mul(sign)
    })
}
fn fail(message: impl Into<String>) -> Error {
    http(422, message)
}
fn bounds(value: i64, min: i64, max: i64, name: &str) -> Result<()> {
    if value < min || value > max {
        Err(fail(format!(
            "Value {value} out of range [{min}–{max}] for cron {name} field"
        )))
    } else {
        Ok(())
    }
}
fn field(token: &str, spec: (i64, i64, &str)) -> Result<BTreeSet<i64>> {
    let (min, max, name) = spec;
    let mut values = BTreeSet::new();
    for raw in token.split(',') {
        let part = trim(raw);
        if part.is_empty() {
            return Err(fail(format!("Empty element in cron {name} field")));
        }
        if let Some((base, step)) = part.split_once('/') {
            let step = integer(step)
                .filter(|n| *n > 0)
                .ok_or_else(|| fail(format!("Invalid step \"{step}\" in cron {name} field")))?;
            let (start, end) = if base == "*" {
                (min, max)
            } else if base.contains('-') {
                let mut range = base.split('-');
                let a = range.next().and_then(integer);
                let b = range.next().and_then(integer);
                match (a, b) {
                    (Some(a), Some(b)) => (a, b),
                    _ => {
                        return Err(fail(format!(
                            "Invalid range \"{base}\" in cron {name} field"
                        )));
                    }
                }
            } else {
                (
                    integer(base).ok_or_else(|| {
                        fail(format!("Invalid start \"{base}\" in cron {name} field"))
                    })?,
                    max,
                )
            };
            bounds(start, min, max, name)?;
            bounds(end, min, max, name)?;
            let mut n = start;
            while n <= end {
                values.insert(n);
                let Some(next) = n.checked_add(step) else {
                    break;
                };
                n = next;
            }
        } else if part.contains('-') {
            let mut range = part.split('-');
            let a = range.next().and_then(integer);
            let b = range.next().and_then(integer);
            let (a, b) = match (a, b) {
                (Some(a), Some(b)) => (a, b),
                _ => {
                    return Err(fail(format!(
                        "Invalid range \"{part}\" in cron {name} field"
                    )));
                }
            };
            bounds(a, min, max, name)?;
            bounds(b, min, max, name)?;
            if a > b {
                return Err(fail(format!(
                    "Invalid range {a}-{b} in cron {name} field (start > end)"
                )));
            }
            values.extend(a..=b);
        } else if part == "*" {
            values.extend(min..=max);
        } else {
            let n = integer(part)
                .ok_or_else(|| fail(format!("Invalid value \"{part}\" in cron {name} field")))?;
            bounds(n, min, max, name)?;
            values.insert(n);
        }
    }
    if values.is_empty() {
        return Err(fail(format!("Empty result for cron {name} field")));
    }
    Ok(values)
}
fn parse(expression: &str) -> Result<Vec<BTreeSet<i64>>> {
    let expression = trim(expression);
    if expression.is_empty() {
        return Err(fail("Cron expression must not be empty"));
    }
    let tokens = expression
        .split(space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if tokens.len() != 5 {
        return Err(fail(format!(
            "Cron expression must have exactly 5 fields, got {}: \"{expression}\"",
            tokens.len()
        )));
    }
    tokens
        .iter()
        .zip(SPECS)
        .map(|(token, spec)| field(token, spec))
        .collect()
}
#[derive(Clone, Copy)]
enum Zone {
    Iana(chrono_tz::Tz),
    Fixed(FixedOffset),
    SystemV(i32),
}
fn zone(raw: &str) -> Result<Zone> {
    let invalid = || fail(format!("Invalid timezone: {raw}"));
    if let Some((sign, value)) = raw
        .strip_prefix('+')
        .map(|value| (1, value))
        .or_else(|| raw.strip_prefix(['-', '−']).map(|value| (-1, value)))
    {
        if !value.is_ascii() {
            return Err(invalid());
        }
        let parts = value.split(':').collect::<Vec<_>>();
        let (hour, minute) = match parts.as_slice() {
            [v] if v.len() == 2 => (*v, "00"),
            [v] if v.len() == 4 => (&v[..2], &v[2..]),
            [h, m] if h.len() == 2 && m.len() == 2 => (*h, *m),
            _ => return Err(invalid()),
        };
        if !hour.bytes().all(|c| c.is_ascii_digit()) || !minute.bytes().all(|c| c.is_ascii_digit())
        {
            return Err(invalid());
        }
        let hour: i32 = hour.parse().map_err(|_| invalid())?;
        let minute: i32 = minute.parse().map_err(|_| invalid())?;
        if hour > 23 || minute > 59 {
            return Err(invalid());
        }
        return FixedOffset::east_opt(sign * (hour * 3600 + minute * 60))
            .map(Zone::Fixed)
            .ok_or_else(invalid);
    }
    raw.parse::<chrono_tz::Tz>()
        .ok()
        .or_else(|| {
            chrono_tz::TZ_VARIANTS
                .iter()
                .copied()
                .find(|z| z.name().eq_ignore_ascii_case(raw))
        })
        .map(Zone::Iana)
        .or_else(|| icu_legacy_zone(raw))
        .ok_or_else(invalid)
}

// ICU aliases outside IANA tzdb. Keep the caller's stored spelling and use
// these targets only for scheduling. Source: Unicode ICU icuzones (78.2).
// https://github.com/unicode-org/icu/blob/release-78.2/icu4c/source/tools/tzcode/icuzones
fn icu_legacy_zone(raw: &str) -> Option<Zone> {
    use chrono_tz::{Africa, America, Asia, Australia, Etc, Europe, Pacific};

    let name = raw.to_ascii_uppercase();
    let zone = match name.as_str() {
        "ACT" => Australia::Darwin,
        "AET" => Australia::Sydney,
        "AGT" => America::Argentina::Buenos_Aires,
        "ART" => Africa::Cairo,
        "AST" => America::Anchorage,
        "BET" => America::Sao_Paulo,
        "BST" => Asia::Dhaka,
        "CAT" => Africa::Maputo,
        "CNT" => America::St_Johns,
        "CST" => America::Chicago,
        "CTT" => Asia::Shanghai,
        "EAT" => Africa::Addis_Ababa,
        "ECT" => Europe::Paris,
        "IET" => America::Indiana::Indianapolis,
        "IST" => Asia::Kolkata,
        "JST" => Asia::Tokyo,
        "MIT" => Pacific::Apia,
        "NET" => Asia::Yerevan,
        "NST" => Pacific::Auckland,
        "PLT" => Asia::Karachi,
        "PNT" => America::Phoenix,
        "PRT" => America::Puerto_Rico,
        "PST" | "US/PACIFIC-NEW" => America::Los_Angeles,
        "SST" => Pacific::Guadalcanal,
        "VST" => Asia::Ho_Chi_Minh,
        "CANADA/EAST-SASKATCHEWAN" => America::Regina,
        "SYSTEMV/AST4" => Etc::GMTPlus4,
        "SYSTEMV/EST5" => Etc::GMTPlus5,
        "SYSTEMV/CST6" => Etc::GMTPlus6,
        "SYSTEMV/MST7" => Etc::GMTPlus7,
        "SYSTEMV/PST8" => Etc::GMTPlus8,
        "SYSTEMV/YST9" => Etc::GMTPlus9,
        "SYSTEMV/HST10" => Etc::GMTPlus10,
        "SYSTEMV/AST4ADT" => return Some(Zone::SystemV(4)),
        "SYSTEMV/EST5EDT" => return Some(Zone::SystemV(5)),
        "SYSTEMV/CST6CDT" => return Some(Zone::SystemV(6)),
        "SYSTEMV/MST7MDT" => return Some(Zone::SystemV(7)),
        "SYSTEMV/PST8PDT" => return Some(Zone::SystemV(8)),
        "SYSTEMV/YST9YDT" => return Some(Zone::SystemV(9)),
        _ => return None,
    };
    Some(Zone::Iana(zone))
}

// ICU retains the historical System V DST rules, even for future dates.
// Both transitions are at 02:00 local time using the pre-transition offset.
fn system_v_offset(date: DateTime<Utc>, hours_west: i32) -> FixedOffset {
    let calendar_day = |month, day| NaiveDate::from_ymd_opt(date.year(), month, day).unwrap();
    let last_sunday = |month, day| {
        let end = calendar_day(month, day);
        end - Days::new(end.weekday().num_days_from_sunday().into())
    };
    let (start, end) = match date.year() {
        1974 => (calendar_day(1, 6), last_sunday(11, 30)),
        1975 => (calendar_day(2, 23), last_sunday(10, 31)),
        _ => (last_sunday(4, 30), last_sunday(10, 31)),
    };
    let transition = |day: NaiveDate, hour| day.and_hms_opt(hour, 0, 0).unwrap().and_utc();
    let daylight = date.timestamp() >= i64::from(i32::MIN)
        && date >= transition(start, (2 + hours_west) as u32)
        && date < transition(end, (1 + hours_west) as u32);
    FixedOffset::west_opt((hours_west - i32::from(daylight)) * 3600).unwrap()
}

fn local_parts(date: DateTime<impl TimeZone>) -> [i64; 5] {
    [
        date.minute() as i64,
        date.hour() as i64,
        date.day() as i64,
        date.month() as i64,
        date.weekday().num_days_from_sunday() as i64,
    ]
}

pub(super) fn stamp(ms: i64) -> Result<String> {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .ok_or_else(|| http(500, "Internal server error"))
}
pub(super) fn validate_cron(expression: &str) -> Result<()> {
    parse(expression).map(|_| ())
}

pub(super) fn validate_timezone(time_zone: &str) -> Result<()> {
    zone(time_zone).map(|_| ())
}

pub(super) fn next_tick(expression: &str, time_zone: &str, after: i64) -> Result<Option<i64>> {
    // Legacy validates timezone before cron, even when both are invalid.
    let zone = zone(time_zone)?;
    let cron = parse(expression)?;
    let mut cursor = after
        .div_euclid(60_000)
        .checked_add(1)
        .and_then(|v| v.checked_mul(60_000))
        .ok_or_else(|| http(500, "Internal server error"))?;
    for _ in 0..366 * 24 * 60 * 5 {
        let date = DateTime::<Utc>::from_timestamp_millis(cursor)
            .ok_or_else(|| http(500, "Internal server error"))?;
        let parts = match zone {
            Zone::Iana(zone) => {
                use chrono_tz::Europe::{Athens, Chisinau, Tiraspol};
                // IANA 2026a records Moldova following EU transitions from
                // 2022, while the bundled chrono-tz data is still 2025b.
                // https://www.iana.org/time-zones/releases#2026a
                let zone = if (zone == Chisinau || zone == Tiraspol) && date.year() >= 2022 {
                    Athens
                } else {
                    zone
                };
                local_parts(date.with_timezone(&zone))
            }
            Zone::Fixed(offset) => local_parts(date.with_timezone(&offset)),
            Zone::SystemV(hours_west) => {
                local_parts(date.with_timezone(&system_v_offset(date, hours_west)))
            }
        };
        if cron
            .iter()
            .zip(parts)
            .all(|(set, part)| set.contains(&part))
        {
            return Ok(Some(cursor));
        }
        cursor = cursor
            .checked_add(60_000)
            .ok_or_else(|| http(500, "Internal server error"))?;
    }
    Ok(None)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn ms(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    #[test]
    fn preserves_iana_boundaries_dst_and_numeric_offsets() {
        for (cron, zone, start, end) in [
            (
                "0 0 * * *",
                "Asia/Shanghai",
                "2026-10-27T15:59:00Z",
                "2026-10-27T16:00:00Z",
            ),
            (
                "30 2 * * *",
                "America/New_York",
                "2026-03-08T06:00:00Z",
                "2026-03-09T06:30:00Z",
            ),
            (
                "30 1 * * *",
                "US/Eastern",
                "2026-11-01T05:30:00Z",
                "2026-11-01T06:30:00Z",
            ),
            (
                "0 0 * * *",
                "+08:00",
                "2026-10-27T15:59:00Z",
                "2026-10-27T16:00:00Z",
            ),
        ] {
            assert_eq!(next_tick(cron, zone, ms(start)).unwrap(), Some(ms(end)));
        }
    }
    #[test]
    fn matches_node_22_scheduler_for_icu_legacy_names_and_offsets() {
        // Expected ticks from the Node 22.23.1 nextCronTickInTimeZone path,
        // using both seasons and the System V gap and overlap.
        for (cron, zone, start, end) in [
            (
                "0 10 * * *",
                "pSt",
                "2026-03-28T15:59:00Z",
                "2026-03-28T17:00:00Z",
            ),
            (
                "0 10 * * *",
                "PST",
                "2026-12-01T17:59:00Z",
                "2026-12-01T18:00:00Z",
            ),
            (
                "0 10 * * *",
                "US/Pacific-New",
                "2026-03-28T15:59:00Z",
                "2026-03-28T17:00:00Z",
            ),
            (
                "0 10 * * *",
                "Canada/East-Saskatchewan",
                "2026-03-28T15:59:00Z",
                "2026-03-28T16:00:00Z",
            ),
            (
                "0 10 * * *",
                "SystemV/PST8PDT",
                "2026-03-28T15:59:00Z",
                "2026-03-28T18:00:00Z",
            ),
            (
                "0 10 * * *",
                "SystemV/PST8",
                "2026-07-28T15:59:00Z",
                "2026-07-28T18:00:00Z",
            ),
            (
                "0 2 * * *",
                "systemv/pst8pdt",
                "2026-04-26T09:59:00Z",
                "2026-04-27T09:00:00Z",
            ),
            (
                "30 1 * * *",
                "SystemV/PST8PDT",
                "2026-10-25T08:30:00Z",
                "2026-10-25T09:30:00Z",
            ),
            (
                "0 0 * * *",
                "SystemV/PST8PDT",
                "1974-01-06T10:00:00Z",
                "1974-01-07T07:00:00Z",
            ),
        ] {
            assert_eq!(
                next_tick(cron, zone, ms(start)).unwrap(),
                Some(ms(end)),
                "{zone}"
            );
        }
        for zone in ["IST", "+0530", "+05:30"] {
            assert_eq!(
                next_tick("7 10 * * *", zone, ms("2026-12-01T04:36:00Z")).unwrap(),
                Some(ms("2026-12-01T04:37:00Z")),
                "{zone}"
            );
        }
        assert_eq!(
            next_tick("7 10 * * *", "−05:30", ms("2026-12-01T15:36:00Z")).unwrap(),
            Some(ms("2026-12-01T15:37:00Z"))
        );
        for zone in [
            "GMT+08:00",
            "+8",
            "+24:00",
            "+08:00:00",
            "−０５:３０",
            "SystemV/PST8DST",
            "Etc/Unknown",
        ] {
            assert!(validate_timezone(zone).is_err(), "{zone}");
        }
    }

    #[test]
    fn matches_moldovan_spring_transitions_before_and_after_2022() {
        for zone in ["Europe/Chisinau", "Europe/Tiraspol"] {
            for (cron, after, tick) in [
                ("30 3 * * *", "2021-03-28T00:00:00Z", "2021-03-28T00:30:00Z"),
                ("30 2 * * *", "2021-03-28T00:00:00Z", "2021-03-28T23:30:00Z"),
                ("30 3 * * *", "2027-03-28T00:00:00Z", "2027-03-29T00:30:00Z"),
                ("30 2 * * *", "2027-03-28T00:00:00Z", "2027-03-28T00:30:00Z"),
            ] {
                assert_eq!(
                    next_tick(cron, zone, ms(after)).unwrap(),
                    Some(ms(tick)),
                    "{zone}"
                );
            }
        }
    }

    #[test]
    fn preserves_node_decimal_prefix_and_dom_and_dow() {
        assert_eq!(parse("0x10 1 * * *").unwrap()[0], BTreeSet::from([0]));
        assert_eq!(
            parse("1suffix 2/3ignored * * *").unwrap()[0],
            BTreeSet::from([1])
        );
        assert!(
            next_tick("0 1 1 * 1", "UTC", ms("2026-10-01T00:00:00Z"))
                .unwrap()
                .is_some_and(|m| DateTime::<Utc>::from_timestamp_millis(m).unwrap().day() == 1)
        );
        assert_eq!(
            stamp(ms("0044-01-01T00:00:00Z")).unwrap(),
            "0044-01-01T00:00:00.000Z"
        );
    }
    #[test]
    fn matches_current_node_calendar_oracle() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("schedule-cases.json")).unwrap();
        for case in cases {
            let start = DateTime::parse_from_rfc3339(case["after"].as_str().unwrap())
                .unwrap()
                .timestamp_millis();
            let result = next_tick(
                case["expression"].as_str().unwrap(),
                case["timezone"].as_str().unwrap(),
                start,
            )
            .unwrap()
            .map(stamp)
            .transpose()
            .unwrap();
            assert_eq!(json!(result), case["next"], "{case}");
        }
    }
}
