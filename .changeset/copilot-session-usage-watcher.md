---
'@newrelic/preflight': minor
---

Copilot CLI sessions now report exact token cost, whether they run in a terminal or in VS Code's Agent mode. Preflight reads each model call's tokens from the session's own event log under `~/.copilot/session-state` (or `$COPILOT_HOME`), so a session no longer needs the Copilot SDK extension, `--experimental`, or the VS Code debug log to be priced from real counts. A call that the extension also reports is counted once. Claude models the Copilot CLI records with a dotted version, such as `claude-opus-5.5` and `claude-sonnet-5.5`, are now priced, where they were counted at $0 before. A token report now also labels its session with the platform it came from, so a Copilot session no hook has seen is no longer saved as `claude-code`. Set `NR_AI_ENABLE_COPILOT_SESSION_USAGE_WATCHER=0` to turn it off.
