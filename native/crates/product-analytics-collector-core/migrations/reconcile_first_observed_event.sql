UPDATE rudder_analytics.product_analytics_collector_installations installation
SET first_observed_event_at = observed.first_observed_at
FROM (
  SELECT installation_id, min(occurred_at) AS first_observed_at
  FROM rudder_analytics.product_analytics_collector_events
  WHERE environment = 'production'
    AND is_internal = false
    AND event_name = ANY($1)
    AND schema_version = 1
    AND consent_version IS NOT NULL
    AND btrim(consent_version) <> ''
    AND char_length(consent_version) <= 80
    AND consent_epoch >= 1
  GROUP BY installation_id
) observed
WHERE installation.installation_id = observed.installation_id
  AND (installation.first_observed_event_at IS NULL
       OR observed.first_observed_at < installation.first_observed_event_at);
