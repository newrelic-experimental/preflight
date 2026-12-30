---
'@newrelic/preflight': patch
---

`nr_observe_get_session_history` now caps the list at 20 sessions when `limit` isn't a number, instead of returning every stored session. A `weeks` that isn't a number now falls back to its default in the trends and platform comparison tools, and a non-numeric `limit` or `weeks` is handled the same way across the session history, trends, platform comparison and agent team cost tools.
