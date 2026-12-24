---
'@newrelic/preflight': patch
---

When one of the watchers that read Claude Code transcripts, subagents and workflows, VS Code Copilot Chat debug logs, or the GitHub Copilot desktop app's usage database hits an error, its warning in Preflight's log now gives the cause under `error` (for example `EACCES: permission denied` or `database is locked`), plus the error `code` when there is one. Before, the warning gave only the watcher's name, such as `WorkflowWatcher error`, so you couldn't tell a permissions problem from a locked database. The Copilot desktop app's `data.db read failed` warning now gives its cause too.

A failure that repeats on every poll, such as a file Preflight can't read, now logs once a minute with a `suppressed` count of the repeats in between, instead of once per poll. It logs again at once after the watcher recovers and then fails again.
