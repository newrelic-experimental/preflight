---
'@newrelic/preflight': patch
---

Kiro shell commands are now categorized. The collector reads the command from Kiro's `execute_bash` (agent engine v3) and `shell` (engine v2) tools, so `bash_calls_by_category` is filled for Kiro CLI sessions as it is for Claude Code.
