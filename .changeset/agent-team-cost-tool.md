---
'@newrelic/preflight': minor
---

New MCP tool `nr_observe_get_agent_team_cost` reports what each Claude Code agent team run cost. In split-pane mode every teammate is its own session, so a team's spend used to be spread across unrelated sessions. The tool adds the teammate sessions to the lead session that started them and lists each member's cost.
