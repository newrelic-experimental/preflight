---
title: Troubleshooting
description: Common setup and connection problems with Preflight, and how to fix them.
---

# NR AI Coding Observability: Preflight — Troubleshooting

Common setup and connection problems, and how to fix them.

---

## Start here

Before anything else, run:

```bash
preflight doctor
```

It checks your config, hook wiring, daemon status, storage permissions, and New Relic connectivity, and prints a fix command next to anything that's broken. Most setup problems are one of these checks failing.

For scripts, `preflight doctor --json` prints the checks as a JSON array. This lists the failing ones:

```bash
preflight doctor --json | jq -r '.[] | select(.status == "fail") | .check'
```

Both forms exit 0 when every check passes, 1 when any check fails, and 2 when the only problems are warnings. A script that treats warnings as healthy should test for `$? -ne 1`.

---

## MCP server won't start (wrong Node version)

**Symptom:** Preflight is installed and `~/.mcp.json` looks correct, but the MCP connection fails — most commonly reported from **Claude Code for VS Code**, where the extension host doesn't always resolve `node` the same way your terminal does.

**Cause:** Preflight requires **Node.js v22 or higher** (see [Requirements](../README.md#requirements)). If you installed Node via [nvm](https://github.com/nvm-sh/nvm) and the MCP client launches `node` from `PATH` rather than from a login shell, it can resolve to a stale nvm-installed version instead of your intended default — even after running `nvm alias default <version>`, since that only changes what a _new shell_ resolves to, not what a GUI process already has cached or resolves via a different mechanism.

**Fix:** Point `~/.mcp.json` directly at the Node binary and Preflight script you want to run, instead of relying on `PATH` resolution:

```json
{
  "mcpServers": {
    "newrelic-preflight": {
      "command": "/absolute/path/to/.nvm/versions/node/vX.Y.Z/bin/node",
      "args": [
        "/absolute/path/to/.nvm/versions/node/vX.Y.Z/lib/node_modules/@newrelic/preflight/dist/index.js",
        "--stdio"
      ]
    }
  }
}
```

Find your actual paths with:

```bash
nvm which <version>                          # -> the node binary path
npm root -g                                  # -> the global node_modules path (for the args entry)
```

`preflight install` also registers the server at user scope with the Claude Code CLI. That entry starts in folders where `~/.mcp.json` does not apply, so give it the same command and restart your AI tool after editing the config:

```bash
claude mcp remove --scope user newrelic-preflight
claude mcp add --scope user newrelic-preflight -- /absolute/path/to/node /absolute/path/to/dist/index.js --stdio
```

---

## Events are captured but nothing reaches New Relic (Claude Code)

**Symptom:** Hooks write to `~/.newrelic-preflight/buffer-*.jsonl`, but no events arrive and no error appears. `preflight doctor` shows a warning on **MCP server registration**.

**Cause:** Claude Code does not start an MCP server that only lives in `~/.mcp.json` until you approve it in an interactive prompt. If you never saw the prompt, or declined it, the server never runs and nothing sends the buffered events. `preflight install` now registers the server at user scope, which starts everywhere with no prompt, but a machine installed earlier can still have only the `~/.mcp.json` entry.

**Fix:** Run the command `doctor` prints, which looks like this:

```bash
claude mcp add --scope user newrelic-preflight -- /path/to/preflight --stdio
```

Or re-run `preflight install`. The check reads Claude Code's `.claude.json` (under `CLAUDE_CONFIG_DIR` when that is set) for a user-scope entry. It does not start the server. When the `claude` CLI is not installed, or `.claude.json` cannot be read, the check reports that it could not tell and does not count as a warning.

---

## Claude Desktop shows no session data

**Symptom:** Preflight is configured as an MCP server for the Claude Desktop app, but the dashboard never shows any activity from it.

**Cause:** This is expected — **Claude Desktop is not a supported platform for automatic observability.** Preflight's automatic capture relies on a hook/callback mechanism (`PreToolUse`/`PostToolUse`) that fires on every built-in tool call. Claude Desktop can load Preflight as an MCP server, but it has no such hook mechanism — see [ADAPTERS.md](https://newrelic-experimental.github.io/preflight/adapters/) for how visibility tiers work across platforms. Without hooks, none of Desktop's built-in tool calls are ever reported to Preflight, so there's nothing for the dashboard to show.

**Fix:** none — this is a platform limitation, not a bug. Use one of the platforms listed under [Works With](../README.md#works-with) for automatic capture.

---

## Still stuck?

Open an issue: [github.com/newrelic-experimental/preflight/issues](https://github.com/newrelic-experimental/preflight/issues)
