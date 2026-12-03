---
'@newrelic/preflight': patch
---

The `ai.git.*` gauges now count only the reporting session's own commits, pushes and pull requests. Before, each engine also counted the day's earlier sessions, and a session whose id was corrected counted the wrong guess's activity again under the right id. Adding `max()` per session across sessions repeated each pull request once per later session, so the Cost per PR widgets read low. Commits read from `git log` no longer count toward a session. A `--local` dashboard counts every session it forwards under its own `local-` id, the same id its cost goes out under.
