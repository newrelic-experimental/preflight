---
'@newrelic/preflight': minor
---

Kiro CLI subagent calls now carry their metadata. Preflight records a short description of what the call is for, the size of its prompt or task, and the subagent's name where Kiro sends one, so Kiro subagent runs show up the way Claude Code and Copilot ones do. The prompt text itself is not stored unless content recording is on.
