---
'@newrelic/preflight': minor
---

`nr_observe_report_skill_outcome` now takes `reason` from a fixed list of codes (`tests_failed`, `build_failed`, `lint_failed`, `missing_input`, `permission_denied`, `tool_error`, `external_service_error`, `timeout`, `user_cancelled`, `user_rejected`, `blocked_by_dependency`, `not_applicable`, `other`), advertised in the tool's schema. Any other value is recorded as `other` instead of failing the report, and the reply says which value was mapped. `outcome_reason` on `AiSkillRunSummary` can now be grouped by code, and a value that only looks like a code, such as a token, can no longer reach it. Reasons already stored on your machine are left as they were.
