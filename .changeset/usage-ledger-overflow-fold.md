---
'@newrelic/preflight': patch
---

A session whose usage ledger holds more than 200,000 entries no longer loses the cost and tokens of the extra entries when it is reloaded. They are folded into the session's totals, and Preflight logs a warning when it does.
