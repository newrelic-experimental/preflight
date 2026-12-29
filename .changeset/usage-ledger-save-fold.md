---
'@newrelic/preflight': patch
---

A session file's usage ledger now stops growing at 200,000 entries. When a session passes that, the oldest entries are folded into the ledger's totals on save, so the session's cost, tokens, per-day and per-model figures stay the same. Preflight logs a warning the first time it does this in a process.
