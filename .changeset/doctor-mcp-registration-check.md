---
'@newrelic/preflight': minor
---

`preflight doctor` now warns when Claude Code is not starting the Preflight MCP server. A server that only lives in `~/.mcp.json` does not start until you approve it in Claude Code's prompt, so hooks keep capturing events that nothing sends. The new "MCP server registration" check looks for a user-scope entry and prints the `claude mcp add --scope user` command that fixes it. It exits 2 like other warnings, and reports that it could not tell, without a warning, when the `claude` CLI is not installed.
