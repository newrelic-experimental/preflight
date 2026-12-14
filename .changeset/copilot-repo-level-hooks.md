---
'@newrelic/preflight': patch
---

GitHub Copilot CLI hooks installed at `.github/hooks/` in a repository now record tool calls. Copilot CLI sends those hooks a different payload from the user-level hooks directory, and the collector used to drop it without a sign. Its tool names (`view`, `bash`, `create`, `edit`, `glob`, `task`) now map to `Read`, `Bash`, `Write`, `Edit`, `Glob` and `Agent`, so a subagent call is no longer counted as `Bash`.
