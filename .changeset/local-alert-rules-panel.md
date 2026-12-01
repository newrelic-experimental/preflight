---
'@newrelic/preflight': minor
---

The Alerts view now has a Local Alert Rules panel. It lists each rule from `alerts/rules.json` with its type, threshold, severity, channels and whether it is firing or disabled, and lets you enable or disable, edit, add and delete rules and save them without a restart. A save is refused if the file changed on disk since you opened the page or holds an invalid rule, so hand-written rules are never overwritten. Two new dashboard routes, `GET` and `POST /api/alerts/rules`, serve the list and save it.
