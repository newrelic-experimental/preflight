---
'@newrelic/preflight': patch
---

When one of the watchers that read Claude Code transcripts, subagents and workflows, VS Code Copilot Chat debug logs, or the GitHub Copilot desktop app's usage database hits an error, its warning in Preflight's log now gives the cause under `error` (for example `EACCES: permission denied` or `database is locked`). Before, the warning gave only the watcher's name, such as `WorkflowWatcher error`, so you couldn't tell a permissions problem from a locked database. The Copilot desktop app's `data.db read failed` warning now gives its cause too.
