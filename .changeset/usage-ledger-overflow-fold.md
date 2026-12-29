---
'@newrelic/preflight': patch
---

A session whose usage ledger holds more than 200,000 entries now keeps the per-model cost, workflow run cost and unpriced and estimated call counts of the extra entries when it is reloaded. Preflight logs a warning the first time it loads such a session.
