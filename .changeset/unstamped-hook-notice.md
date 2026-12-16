---
'@newrelic/preflight': patch
---

A Codex, Droid, Gemini CLI, OpenCode or Kilo Code server now explains a session it cannot resolve because the engine's hook command has no `MCP_CLIENT` stamp. It logs one warning, and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a hint to re-run the documented hook setup. The unstamped hook's session is still never adopted.
