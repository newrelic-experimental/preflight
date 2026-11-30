---
'@newrelic/preflight': minor
---

The Alerts view now has a read-only Local Alert Rules panel. It lists each rule from `alerts/rules.json` with its type, threshold, severity, channels and whether it is firing or disabled, and says so when local alerts are off or no rules are loaded. A new `GET /api/alerts/rules` dashboard route serves the same list.
