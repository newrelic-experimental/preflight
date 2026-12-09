---
'@newrelic/preflight': patch
---

Added `examples/it-rollout/`, a starting point for rolling Preflight out through Jamf or another MDM tool as root. It has an install script that pins a version, merges an org-wide tier, registers the MCP server at user scope and checks the result, plus the tier definition, key helper and a README. The fleet deployment guide links to it.
