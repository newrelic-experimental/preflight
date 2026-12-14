---
'@newrelic/preflight': patch
---

On Kiro CLI, a subagent's task no longer counts as a new user prompt. A skill run that was open when the subagent started stays open after it returns, and the parent's later tool calls keep their skill attribution.
