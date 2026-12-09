---
'@newrelic/preflight': minor
---

Each `AiSkillRunSummary` row now has an `outcome` (`succeeded`, `partial`, `failed` or `unknown`) and an `outcome_source` of `inferred`. Preflight reads the outcome from the run's failed calls, retry or thrash alerts, anti-patterns, and whether the same skill ran again straight after it. It is a heuristic, not the skill author's verdict. The row can now arrive a little after the run ends, since Preflight waits to see whether the skill ran again.
