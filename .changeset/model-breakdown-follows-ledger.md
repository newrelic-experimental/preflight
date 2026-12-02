---
'@newrelic/preflight': patch
---

A session's per-model usage now adds up to its total cost when several Preflight processes (a restarted engine, a second engine, the dashboard) each saw part of it. Before, a call that two processes both recorded counted twice in the per-model requests and spend while the session total counted it once, and a model saved by more than one process kept only the larger figure instead of both. The per-model spend on the Today view and the model list on a session now match what the session cost. Sessions already saved are not repaired.
