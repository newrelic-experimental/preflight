---
'@newrelic/preflight': patch
---

Sessions saved by the `--local` dashboard now record which skills, tools and subagents their cost went to, so the usage panel on Today and History fills in its Skills, tool, subagent and plugin tables for them, as it already did for sessions saved by an MCP server. Sessions saved before this change stay without that breakdown.
