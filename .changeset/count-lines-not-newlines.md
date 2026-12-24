---
'@newrelic/preflight': patch
---

Lines added and removed per task, and the line count of a Grep result, no longer count a trailing newline as an extra line, so they match what an editor, `wc -l` or `git diff --stat` shows. Task totals drop by about one for each written or edited text that ends in a newline, and an empty Grep result no longer reports one line. Sessions recorded before this change keep their old counts, so totals from before and after are not directly comparable.
