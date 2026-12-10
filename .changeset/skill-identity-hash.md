---
'@newrelic/preflight': minor
---

Each skill run summary now says which version of the skill ran. On Claude Code, `AiSkillRunSummary` carries `skill_hash` (a short digest of the skill's `SKILL.md` as Preflight saw it when the run started), `skill_origin` (`plugin`, `repo` or `user`) and, for plugin skills, `skill_owner` (the plugin's author). Compare a skill's success rate before and after you edit it. The attributes are left off when the skill file can't be found, and nothing is read when `highSecurity` is on.
