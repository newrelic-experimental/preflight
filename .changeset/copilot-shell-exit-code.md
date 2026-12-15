---
'@newrelic/preflight': patch
---

GitHub Copilot CLI shell commands that exit non-zero are now recorded as failed, with their exit code. Copilot reports every finished shell command as a successful result and states the exit code only in the result text, so these commands used to count as successes with no exit code. Failure rates, anti-pattern and task-completion signals, and the exit-code breakdown now reflect them, for both the user-level and the repository-level hooks file. Exit 1 from `grep`, `rg`, `diff` and `test` (no match, files differ, false) still counts as a success, as it does for Claude Code, and its exit code is recorded.
