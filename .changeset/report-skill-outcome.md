---
'@newrelic/preflight': minor
---

A skill can now report how its own run went. Add a step to its `SKILL.md` that calls the new `nr_observe_report_skill_outcome` tool with `succeeded`, `partial` or `failed` and an optional reason code. The run's `AiSkillRunSummary` row then carries that outcome with `outcome_source: reported`, and the new `inferred_outcome` attribute keeps Preflight's own reading beside it so you can see where a skill's self-report and the measured signals disagree. Runs that do not report keep their inferred outcome. Notes sent with a report go to a new `AiSkillRunNote` event, which is redacted, only sent when content recording is on, and routed like other personal-only events.
