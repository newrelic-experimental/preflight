---
'@newrelic/preflight': patch
---

The weekly Cache Hit % Trend (Adoption and Cost dashboard) and Cache Hit Rate Trend (Personal dashboard) widgets now compute from per-turn token counts, so a session that spans a week boundary no longer skews the weeks it overlaps. The trend covers the main agent's turns only, so it can sit slightly apart from the 7-day Cache Hit % widgets, which also count subagent and self-reported tokens. It also reaches back only as far as your account keeps custom events (30 days by default), so on a default account the older weeks of the 8-week chart are empty. Raise the account's custom event retention to fill them.
