---
'@newrelic/preflight': patch
---

Kiro CLI subagent calls now count as agent calls. Kiro's `invoke_sub_agent` (engine v3) and `subagent` (engine v2) tools were reported as an unknown tool before, so subagent work did not show up in agent metrics.
