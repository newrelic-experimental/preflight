---
'@newrelic/preflight': patch
---

Sessions saved by the `--local` dashboard now record which skills, tools and subagents their cost went to, as sessions saved by an MCP server already did. For those sessions, the usage panel on Today and History now fills in its Skills, subagent and plugin tables, the cost of each tool, and the share of spend with attribution. Sessions saved before this change stay without that breakdown.
