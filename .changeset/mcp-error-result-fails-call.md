---
'@newrelic/preflight': patch
---

**A GitHub MCP pull request create or merge that fails on Cursor or Windsurf no longer counts as created or merged.** Cursor's `afterMCPExecution` and Windsurf's `post_mcp_tool_use` hooks recorded every MCP call as a success. A failed `create_pull_request` or `merge_pull_request` call still added one to `prMetrics.created` or `prMetrics.merged` and to `ai.git.pr_created` or `ai.git.pr_merged`. A call whose tool result has `isError: true` is now recorded as a failed call, so it counts nothing. On Windsurf this works only when `mcp_result` is the tool result. A failure sent as plain text still counts.
