---
'@newrelic/preflight': patch
---

A session's per-model usage now adds up to its total cost after a restart or when another Preflight process takes the session over. Before, each model's saved counts and spend kept the larger of the two saves instead of both, so the per-model spend on the Today view and the model list on a session could come out lower than what the session cost. Sessions already saved are not repaired.
