---
'@newrelic/preflight': patch
---

The example IT rollout kit in `examples/it-rollout/` now puts the IT tier last by default, lists only the safe-shared event types and sets `"logs": false`, so the IT account receives no file paths or commands, even on a machine where it is the only New Relic tier. Its gauges still carry tool names, `repo_url`, `project_id`, `developer` and `session_id`. The script now needs Preflight 1.82.0 or later, accepts a new install on a machine with no New Relic account of its own, and updates an IT tier that is already in a user's config when it differs from `it-tier.json`.
