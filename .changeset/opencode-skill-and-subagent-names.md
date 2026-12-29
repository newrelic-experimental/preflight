---
'@newrelic/preflight': patch
---

opencode skill loads now record which skill was loaded, so they show up as skill runs. opencode subagents (the `task` tool) are now recorded as agent calls, not as an unknown tool: copy the updated plugin snippet from the opencode setup instructions into your `preflight.js` plugin file to pick this up. The setup instructions' known-gaps note now matches what opencode sends: a call that fails is recorded as a timeout, a shell command that exits non-zero is recorded as a success, and MCP tools are reported as unknown.
