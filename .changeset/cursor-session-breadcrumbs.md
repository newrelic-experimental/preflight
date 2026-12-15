---
'@newrelic/preflight': patch
---

Cursor's `sessionStart` and `sessionEnd` hooks, and the Claude Code `SessionStart` hook Cursor runs from `~/.claude/settings.json`, now file their session breadcrumbs under `cursor` instead of the shared `unattributed` pool. Before, a Codex, Gemini CLI, Kiro, OpenCode, Kilo Code, Droid or Copilot server whose own hooks had not filed a session yet could adopt a Cursor chat's session id and record its cost there. A Claude Code hook that inherits Cursor's environment stays under `claude-code`.
