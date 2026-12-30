---
'@newrelic/preflight': patch
---

The weekly Cache Hit % Trend (Adoption and Cost dashboard) and Cache Hit Rate Trend (Personal dashboard) widgets now compute from per-turn token counts, so a session that spans a week boundary no longer skews the weeks it overlaps. Weeks before per-turn cost events were recorded show no data.
