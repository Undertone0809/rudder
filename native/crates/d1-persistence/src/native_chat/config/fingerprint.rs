use sha2::{Digest, Sha256};

pub(super) fn json_revision(value: &serde_json::Value) -> String {
    let encoded = serde_json::to_vec(value).expect("JSON values serialize");
    digest(&encoded)
}

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex_digest(bytes))
}

pub(super) fn hex_digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

// Hermes and Pi persist unprefixed digests inside their profile and environment
// facts. Claude and Cursor include the sha256: tag. Changing either breaks resume.
pub(super) fn env_facts(
    env: &std::collections::BTreeMap<String, String>,
    hash: fn(&[u8]) -> String,
) -> Vec<serde_json::Value> {
    env.iter()
        .map(|(key, value)| serde_json::json!({"name":key, "sha256":hash(value.as_bytes())}))
        .collect()
}

pub(super) fn profile_revision(
    home: &std::path::Path,
    provider: &str,
    names: &[&str],
    hash: fn(&[u8]) -> String,
    changed: &'static str,
) -> super::Result<String> {
    use super::invalid;
    use std::fs;

    const MAX: u64 = 1024 * 1024;
    let unavailable = || {
        invalid(format_args!(
            "selected {provider} profile configuration is unavailable"
        ))
    };
    let mut facts = Vec::new();
    for name in names {
        let path = home.join(name);
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(unavailable()),
        };
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX {
            return Err(invalid(format_args!(
                "selected {provider} profile configuration is invalid"
            )));
        }
        let bytes = fs::read(path).map_err(|_| unavailable())?;
        if bytes.len() as u64 != meta.len() || bytes.len() as u64 > MAX {
            return Err(invalid(changed));
        }
        facts.push(serde_json::json!({"name":name,"sha256":hash(&bytes)}));
    }
    Ok(json_revision(&serde_json::Value::Array(facts)))
}
