---
'@newrelic/preflight': patch
---

`preflight install` now registers the MCP server at user scope with the Claude Code CLI, as well as writing it to `~/.mcp.json`. Claude Code does not start a server that only lives in `~/.mcp.json` until you approve it in a prompt, so a user who never saw the prompt had working hooks and no data in New Relic, with no error. The user-scope entry starts in every folder with no prompt. When the `claude` CLI is not found, or refuses the registration, the install still succeeds, warns, and prints the one command to run once Claude Code is installed. Running the install again replaces the entry. `preflight uninstall` removes it along with Preflight's hooks and `~/.mcp.json` entry. A `--project` install does not register at user scope.
