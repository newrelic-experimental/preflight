---
'@newrelic/preflight': minor
---

A Claude Code skill can now name its own owner. Preflight reads `metadata.author` from the frontmatter of the skill's `SKILL.md`, so repo and user skills get an owner too, and a skill in a plugin that bundles several teams' skills is credited to its own author rather than the plugin's. The plugin manifest's `author` is still used when the skill names none. The owner is sent as `skill_owner` on `AiSkillRunSummary`, and the dashboard's Skills page now shows it in its own Owner column and on the skill's detail view.
