---
'@newrelic/preflight': minor
---

Each `nr` tier can now set its own region with `destination.collectorHost`, so an organization tier in one region no longer has to share the region of the developer's own account. A tier without it uses the top-level `collectorHost`, as before. `nr_observe_get_config`, `/api/settings` and `preflight validate` report each tier's region. `preflight install --tier-file` now keeps a tier's `collectorHost` on that tier instead of lifting it to the top level, so it no longer changes where the developer's own telemetry goes. Tier files that put `collectorHost` beside `destination` still work.
