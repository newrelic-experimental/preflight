---
'@newrelic/preflight': minor
---

The opencode and Kilo Code plugin snippets now report what those tools give them. A tool call that fails (a read of a missing file, an edit whose text is not in the file) is recorded as a failure with its error and duration, instead of a timeout a minute later. A shell command that exits non-zero is recorded as a failure with its exit code. MCP tools are named `mcp__<server>__<tool>`, after the server as the tool lists it, instead of `Unknown`. Edits and writes record their sizes, and a grep records its match count. Copy the snippet from the setup instructions again to get these.
