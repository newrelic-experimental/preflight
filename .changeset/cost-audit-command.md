---
'@newrelic/preflight': minor
---

`preflight cost-audit <session-id>` reprices a Claude Code session from its transcripts and prints the result beside the total Preflight saved for it, so you can see whether a session's cost reads too high (for example a session that was resumed before 1.69.0) and by how much. It only reads: it does not change the saved session or its totals.
