---
'@newrelic/preflight': patch
---

The weekly Cache Hit % Trend (Adoption and Cost dashboard) and Cache Hit Rate Trend (Personal dashboard) widgets now compute from per-turn token counts, so a session that spans a week boundary no longer skews the weeks it overlaps. The trend covers the main agent's turns only, so it can sit slightly apart from the 7-day Cache Hit % widgets, which also count subagent and self-reported tokens. Weeks with no per-turn events, such as before an account started sending data, show no data.
