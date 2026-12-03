use sqlx::postgres::PgConnectOptions;
use url::Url;

const PRODUCTION_ISSUER: &str = "https://accounts.rudderhq.dev";
const PRODUCTION_SUPABASE_PROJECT: &str = "qroqfgbaifzeqlygafjr";

pub struct ExchangeConfig {
    pub issuer: String,
    pub database_url: String,
}

impl ExchangeConfig {
    pub fn from_env() -> Option<Self> {
        Self::read(|key| std::env::var(key).ok())
    }

    fn read(value: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let get = |key| value(key).map(|value| value.trim().to_owned());
        let vercel = get("VERCEL_ENV").filter(|value| !value.is_empty());
        let release = get("IDENTITY_RELEASE_CHANNEL");
        if let Some(vercel) = vercel.as_deref()
            && (!matches!(vercel, "development" | "preview" | "production")
                || release.as_deref() != Some(vercel))
        {
            return None;
        }
        let release = release.as_deref().unwrap_or("development");
        let issuer = get("IDENTITY_BASE_URL")?;
        let url = Url::parse(&issuer).ok()?;
        let host = url.host_str()?;
        let database_url = get("IDENTITY_DATABASE_URL")?;
        let database = database_url.parse::<PgConnectOptions>().ok()?;
        if database.get_socket().is_some() {
            return None;
        }
        let database_ref = database_project_ref(&database);

        match release {
            "preview" | "production" => {
                let origin = url.origin().ascii_serialization();
                if url.scheme() != "https"
                    || !origin_only(&url)
                    || get("IDENTITY_MAIL_MODE").as_deref() == Some("capture")
                {
                    return None;
                }
                let auth_url = Url::parse(
                    &get("IDENTITY_SUPABASE_URL")
                        .filter(|value| !value.is_empty())
                        .or_else(|| get("SUPABASE_URL"))?,
                )
                .ok()?;
                if auth_url.scheme() != "https" || !origin_only(&auth_url) {
                    return None;
                }
                let auth_ref = project_ref(auth_url.host_str()?.strip_suffix(".supabase.co")?)?;
                let expected = get("IDENTITY_SUPABASE_EXPECTED_PROJECT_REF");
                if release == "production" {
                    if origin != PRODUCTION_ISSUER
                        || auth_ref != PRODUCTION_SUPABASE_PROJECT
                        || expected.as_deref().is_some_and(|reference| {
                            !reference.is_empty() && reference != PRODUCTION_SUPABASE_PROJECT
                        })
                    {
                        return None;
                    }
                } else if origin == PRODUCTION_ISSUER
                    || auth_ref == PRODUCTION_SUPABASE_PROJECT
                    || expected.as_deref() != Some(auth_ref)
                {
                    return None;
                }
                if database_ref != Some(auth_ref) {
                    return None;
                }
            }
            "development" | "test" => {
                if !matches!(url.scheme(), "http" | "https")
                    || (url.scheme() != "https" && !is_loopback(host))
                {
                    return None;
                }
                if !is_loopback(database.get_host()) {
                    let database_ref = database_ref?;
                    let allowed = get("IDENTITY_SUPABASE_ALLOWED_DEV_PROJECT_REFS")?;
                    if database_ref == PRODUCTION_SUPABASE_PROJECT
                        || !allowed
                            .split(',')
                            .any(|reference| reference.trim() == database_ref)
                    {
                        return None;
                    }
                }
            }
            _ => return None,
        }
        Some(Self {
            issuer,
            database_url,
        })
    }
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

fn origin_only(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
}

fn project_ref(value: &str) -> Option<&str> {
    (value.len() == 20
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()))
    .then_some(value)
}

fn database_project_ref(database: &PgConnectOptions) -> Option<&str> {
    let host = database.get_host();
    if host.ends_with(".pooler.supabase.com") {
        let (role, reference) = database.get_username().rsplit_once('.')?;
        if role.is_empty() {
            return None;
        }
        project_ref(reference)
    } else {
        project_ref(host.strip_prefix("db.")?.strip_suffix(".supabase.co")?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREVIEW_PROJECT: &str = "fixturepreview123456";

    fn read(fields: &[(&str, &str)]) -> Option<ExchangeConfig> {
        ExchangeConfig::read(|key| {
            fields
                .iter()
                .find(|(name, _)| name == &key)
                .map(|(_, value)| (*value).into())
        })
    }

    #[test]
    fn hosted_channel_binds_issuer_auth_project_and_database_endpoint() {
        let preview_auth = format!("https://{PREVIEW_PROJECT}.supabase.co");
        let preview_db = format!(
            "postgresql://rudder_identity_app.{PREVIEW_PROJECT}@aws-0-test.pooler.supabase.com:6543/postgres"
        );
        let production_db = format!(
            "postgresql://rudder_identity_app.{PRODUCTION_SUPABASE_PROJECT}@aws-0-test.pooler.supabase.com:6543/postgres"
        );
        let preview = [
            ("VERCEL_ENV", "preview"),
            ("IDENTITY_RELEASE_CHANNEL", "preview"),
            ("IDENTITY_BASE_URL", "https://preview-identity.fixture.test"),
            ("IDENTITY_SUPABASE_URL", &preview_auth),
            ("IDENTITY_SUPABASE_EXPECTED_PROJECT_REF", PREVIEW_PROJECT),
            ("IDENTITY_DATABASE_URL", &preview_db),
        ];
        assert!(read(&preview).is_some());
        for (index, replace) in [
            (1, "production"),
            (2, PRODUCTION_ISSUER),
            (2, "https://preview-identity.fixture.test/path"),
            (4, PRODUCTION_SUPABASE_PROJECT),
            (5, &production_db),
        ] {
            let mut drift = preview;
            drift[index].1 = replace;
            assert!(read(&drift).is_none());
        }
        let production_auth = format!("https://{PRODUCTION_SUPABASE_PROJECT}.supabase.co");
        let production = [
            ("VERCEL_ENV", "production"),
            ("IDENTITY_RELEASE_CHANNEL", "production"),
            ("IDENTITY_BASE_URL", PRODUCTION_ISSUER),
            ("IDENTITY_SUPABASE_URL", &production_auth),
            ("IDENTITY_DATABASE_URL", &production_db),
        ];
        assert!(read(&production).is_some());
        let mut drift = production;
        drift[2].1 = "https://some-other-issuer.fixture.test";
        assert!(read(&drift).is_none());
    }

    #[test]
    fn loopback_development_accepts_no_cloud_and_requires_a_channel_for_vercel() {
        let local = [
            ("IDENTITY_BASE_URL", "http://127.0.0.1:4321"),
            (
                "IDENTITY_DATABASE_URL",
                "postgresql://fixture@127.0.0.1/identity_test",
            ),
        ];
        assert!(read(&local).is_some());
        assert!(read(&[&local[..], &[("VERCEL_ENV", "development")]].concat()).is_none());
        assert!(
            read(
                &[
                    &local[..],
                    &[
                        ("VERCEL_ENV", "development"),
                        ("IDENTITY_RELEASE_CHANNEL", "development")
                    ]
                ]
                .concat()
            )
            .is_some()
        );
        let mut non_tls = local;
        non_tls[0].1 = "http://remote-issuer.fixture.test";
        assert!(read(&non_tls).is_none());
    }
}
