---
'@newrelic/preflight': patch
---

A Copilot CLI tool call that another hook rewrites to failure now counts once, as a failed call with its error. The Copilot CLI reports that call with `PostToolUse` and then `PostToolUseFailure`, and neither carries a tool id, so the failure used to add a second record. The failure now takes the id of the call it follows when its input matches and no new call has started.
