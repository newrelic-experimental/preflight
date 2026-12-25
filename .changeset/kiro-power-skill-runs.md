---
'@newrelic/preflight': minor
---

Kiro: a skill that a Power provides now counts as a skill run, in Kiro CLI and Kiro IDE. Kiro reads a Power's skill through its `kiro_powers` tool, and Preflight records that read as a `Skill` call named `<power>:<skill>`, the same form a Claude Code plugin skill takes. When a Power reads one of its steering files, no run opens.
