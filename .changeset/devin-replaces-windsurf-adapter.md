---
'@newrelic/preflight': minor
---

Preflight now has a `devin` platform for Devin CLI and Devin Desktop (the app Windsurf became), at the community support tier, and the `windsurf` platform is gone. Set `MCP_CLIENT=devin` on the MCP server and prefix the hook command with it (`MCP_CLIENT=devin preflight-collector`) in `.devin/hooks.v1.json`, as the Devin setup steps in `docs/ADAPTERS.md` describe. Devin sends Claude Code-shaped hook events, and the Windsurf Cascade hook events Preflight used to read did not fire on current Devin Desktop builds. `MCP_CLIENT=windsurf` no longer selects a platform, and a Windsurf build from before this change stops being captured. Dashboards and queries that filter on the `windsurf` platform value need `devin`. Devin's hooks carry no token counts, so cost is estimated from payload sizes. The Windsurf hook events (`pre_read_code`, `post_mcp_tool_use` and the rest) and the token report they carried are no longer read.
