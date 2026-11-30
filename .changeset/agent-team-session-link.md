---
'@newrelic/preflight': patch
---

A split-pane Claude Code agent-team teammate's saved session now records `teamName` and `teammateName`, read from its transcript, so a team's sessions can be tied to their lead. The lead's session id starts with the characters after `session-` in `teamName`.
