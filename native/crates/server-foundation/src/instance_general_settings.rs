use serde_json::Value;

// Match normalizeGeneralSettings: a malformed or unknown setting falls back
// to defaults for the entire object; legacy gitIdentity alone is ignored.
pub(crate) fn is_valid(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.iter().all(|(key, value)| match key.as_str() {
        "gitIdentity" => true,
        "censorUsernameInLogs"
        | "showDeveloperDiagnostics"
        | "experimentalPluginsEnabled"
        | "experimentalSitesEnabled"
        | "experimentalGoalsEnabled"
        | "experimentalComputerUseEnabled" => value.is_boolean(),
        "locale" => matches!(value.as_str(), Some("en" | "zh-CN")),
        "productAnalyticsMode" => {
            matches!(value.as_str(), Some("off" | "anonymous" | "account_linked"))
        }
        "productAnalyticsConsentEpoch" => value
            .as_f64()
            .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n >= 1.0),
        _ => false,
    })
}
