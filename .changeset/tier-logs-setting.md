---
'@newrelic/preflight': minor
---

A New Relic tier can now set `"logs": false`. The first New Relic tier, the primary tier, receives a New Relic Logs entry for every tool call with its tool name, file path and command (secrets redacted), whatever its `eventTypes` say. With `"logs": false` on that tier those entries are not sent, while its events, gauges and send-health still are. Use it when the primary tier is an organization account. A machine with no New Relic account of its own now takes an organization tier with `"logs": false` through `preflight install --tier-file` without `--tier-position first`. The fleet docs also no longer say `install` only warns in that case. It refuses unless one of those two is set.
