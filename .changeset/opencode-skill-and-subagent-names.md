---
'@newrelic/preflight': patch
---

opencode skill loads now record which skill was loaded and show up as skill runs, and opencode subagents (the `task` tool) are recorded as agent calls, not as an unknown tool. Copy the updated plugin snippet from the opencode setup instructions into your `preflight.js` plugin file to pick this up. The updated snippet also sends each tool call's start and finish to Preflight in order: the old one could deliver a fast call's finish first, which recorded the call twice, once as a timeout, and lost the skill name. It also keeps sending when one collector fails to start, and no longer throws an uncaught error into opencode when `preflight-collector` is not on your `PATH`. The setup instructions' known-gaps note now matches what opencode sends: a call that fails is recorded as a timeout, a shell command that exits non-zero is recorded as a success, and MCP tools are reported as unknown.
