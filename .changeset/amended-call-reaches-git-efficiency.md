---
'@newrelic/preflight': patch
---

Git efficiency now counts a tool call with its final outcome when that outcome changes after Preflight first counted it. This happens when a failure report follows a success for the same call, or when a late post completes a call that had timed out. Before, `nr_observe_get_git_efficiency` and the dashboard's git efficiency view counted a commit that later failed and missed a push that a late post showed had succeeded, and the commit cadence and the build-before-push check followed the first outcome too. The `ai.git.*` gauges sent to New Relic take the final outcome at their next harvest. A repeated report changes nothing.
