---
'@newrelic/preflight': patch
---

A skill that GitHub Copilot CLI runs through its `skill` tool now opens a skill run, so `AiSkillRunSummary` and the per-skill outcome fields cover Copilot CLI sessions as they do Claude Code. Copilot skill runs carry no skill hash, origin or owner.
