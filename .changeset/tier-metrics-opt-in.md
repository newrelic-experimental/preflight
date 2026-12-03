---
'@newrelic/preflight': minor
---

A tier can now receive the aggregated gauges too. Set `metrics: true` on an `nr` tier in `tiers` and it gets the same `ai.*` gauges as the primary tier, sent with that tier's own license key. Before this, only the primary tier received them, so the dashboards, alert conditions and scorecard rules that read `FROM Metric` stayed empty in every other account. Each tier keeps its own retry buffer, so one unreachable account does not delay another. `nr_observe_get_config` and the dashboard settings now report `metrics` for each tier. Logs and OTLP still go only to the primary tier.
