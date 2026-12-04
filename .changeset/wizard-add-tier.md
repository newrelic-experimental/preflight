---
'@newrelic/preflight': minor
---

`preflight setup` can now add a telemetry tier. In cloud or both mode, the wizard asks whether to add another tier, such as a shared team account or a directory on disk. It asks for a key command so the license key stays out of `config.json`, which event types the tier receives (safe-shared types by default), whether it gets the aggregated gauges, and whether it goes first or last, and explains that the first New Relic tier is the primary tier. Your existing account is kept as the `default` tier, and a tier that would fail to load is skipped with a message.
