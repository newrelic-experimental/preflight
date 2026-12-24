---
'@newrelic/preflight': patch
---

Lines added and removed per task no longer count a trailing newline as an extra line, so a write or edit now matches what an editor, `wc -l` or `git diff --stat` shows. Task totals drop by about one for each written or edited text that ends in a newline. Sessions recorded before this change keep their old counts, so totals from before and after are not directly comparable.
