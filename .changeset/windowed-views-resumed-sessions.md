---
'@newrelic/preflight': patch
---

The dashboard's git efficiency view and activity history heatmap, the "Unpriced models" check in `preflight doctor`, and the instruction drift history loaded at startup now count a session that started before their window and was resumed inside it. They used to pick sessions by start date, so that work was missing. Each still counts only the activity inside its window: the unpriced check counts the calls made on days in its last 7 days, not the whole session's.
