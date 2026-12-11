---
'@newrelic/preflight': patch
---

The IT rollout script (`examples/it-rollout/install-preflight.sh`) no longer registers the MCP server at user scope itself. `preflight install` does that now, so the script only checks that `~/.claude.json` has the entry afterwards and still ends with exit 3 when it does not, for example because the Claude Code CLI is missing for that user. Its minimum supported Preflight version is now 1.81.0, so re-pin `--version` to 1.81.0 or later before you re-run it.
