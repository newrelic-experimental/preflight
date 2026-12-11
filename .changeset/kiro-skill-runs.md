---
'@newrelic/preflight': minor
---

Kiro CLI skill runs are now observed. When Kiro loads an Agent Skill, whether you asked for it in plain words, ran `/<skill>` or a subagent loaded it, Preflight opens a skill run for it, so per-skill outcome and quality analytics cover Kiro. Steering files and Powers are not counted as skill runs, and Kiro runs carry no skill hash, origin or owner. Kiro only runs hooks under its V3 engine.
