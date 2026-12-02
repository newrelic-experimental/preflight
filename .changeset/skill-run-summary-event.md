---
'@newrelic/preflight': minor
---

A new `AiSkillRunSummary` event is sent for each skill run when it ends, with how the run went: failed tool calls, retry alerts and anti-patterns, next to its tool-call count. It joins the run's `AiSkillRun` and `AiWorkUnit` rows on `skill_run_id`, so you can see which skills run clean and which fail or loop, and read cost and duration for the same run from `AiWorkUnit`. It is shared with team and org tiers like `AiWorkUnit`.
