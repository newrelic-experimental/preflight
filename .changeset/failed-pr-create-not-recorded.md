---
'@newrelic/preflight': patch
---

A `gh pr create` that fails because the branch already has an open pull request is no longer recorded as a pull request your session created, even when the command is piped (`| tail`) or chained (`; echo done`, `|| true`) and so exits 0. This applies to Claude Code and Copilot CLI.
