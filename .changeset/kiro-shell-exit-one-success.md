---
'@newrelic/preflight': patch
---

A Kiro shell command that exits 1 because `grep`, `diff` or `test` found nothing is no longer counted as a failed call. Claude Code and Copilot already counted it as a success. Other non-zero exits still count as failures.
