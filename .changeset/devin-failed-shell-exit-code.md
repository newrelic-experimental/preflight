---
'@newrelic/preflight': patch
---

A Devin shell command that exits non-zero is now recorded as a failed call with its exit code. Devin reports every finished shell command as successful and states the exit code only at the end of the output, so failed commands used to count as successes. An exit code of 1 from `grep`, `diff` and `test` still counts as an answer, as it does for Claude Code.
