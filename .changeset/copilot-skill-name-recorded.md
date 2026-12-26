---
'@newrelic/preflight': patch
---

Skill runs in the GitHub Copilot app and Copilot CLI now count. Both send their skill tool as `skill`, and Preflight read the skill name only from a tool named `Skill`, so those calls were recorded with no skill name and opened no skill run.
