---
'@newrelic/preflight': patch
---

The Kilo Code plugin snippet that Preflight's setup instructions print now starts one `preflight-collector` at a time, in the order Kilo calls its hooks. Before, a fast tool call's end could be recorded before its start. Preflight then counted it as a separate call and later recorded the start as a timeout, and a skill load could fail to open its skill run. The snippet also no longer throws an error into Kilo for every tool call when `preflight-collector` is missing from `PATH`. If you installed the snippet before, copy the new one into `.kilo/plugin/preflight.ts` or `~/.config/kilo/plugin/preflight.ts`. The Kilo Code section of the adapters reference now describes what Kilo CLI 7.11.3 actually sends.
