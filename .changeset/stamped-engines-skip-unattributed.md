---
'@newrelic/preflight': patch
---

Codex, Droid, Gemini CLI, OpenCode and Kilo Code servers no longer adopt a session id from the shared `unattributed` breadcrumb pool. Before, one of these servers could adopt the session of another engine whose hook command names no engine, and record that session's cost as its own. Each now reads only breadcrumbs its own `MCP_CLIENT=<engine>` hook command writes. An install set up before v1.76.0 has hook commands without that stamp, so its server stops finding the hook's session and uses a synthetic session id. Re-run the documented hook setup for that engine to fix it.
