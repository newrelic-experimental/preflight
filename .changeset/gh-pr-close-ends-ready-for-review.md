---
'@newrelic/preflight': patch
---

A PR closed without merging through `gh pr close` no longer leaves its session marked "Ready for review" on the Today view. Preflight now reads `gh pr close` and `gh pr reopen` as PR actions, alongside `gh pr merge`. As with a merge, the command must name the PR by number or URL. A close from any session in the same repo ends the PR's open state, and a later `gh pr reopen` puts the session back in "Ready for review". As with a merge, a close or reopen counts only when it succeeded and the command's exit status shows that, so one that failed, ran in the background, or ran before `| tail` changes nothing. `gh pr close`, `gh pr reopen` and `gh pr merge` now also read a PR named by its URL (`gh pr close https://github.com/owner/repo/pull/42`), not only by its number. A close through the GitHub MCP server is not read yet. The Git efficiency view's PR activity lists closes and reopens too.
