---
'@newrelic/preflight': patch
---

**Pull requests no longer count twice on the Git dashboard once their session is saved.** A pull request created or merged through the GitHub MCP server or `gh pr` counted once while its session was live and again once the session was saved, until the dashboard restarted. The same held for the session's commits, pushes and other git activity. The dashboard now matches each saved tool call to its live copy by the call's own id, so each call counts once live, after a save and after a restart. That holds even when the saved copy is filed under another repo or worktree than the live one, as with a call made outside any repo in a session saved under a repo. The match is made within one session. Some agents, such as OpenCode and Kilo Code, pass on call ids from the model provider, and some providers reuse those ids across conversations. Two sessions whose calls share an id now both count. Before, the dashboard dropped one of them.
