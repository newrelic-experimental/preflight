---
'@newrelic/preflight': patch
---

**Cursor and Windsurf conversations are now saved with an estimated cost.** They were saved with no cost, because no engine resolves their session and the session rollup that saves them had no estimate. Preflight now estimates each of their tool calls from the size of its input and output, at about 4 characters per token, priced at the configured model, until the conversation's first exact token report. The estimate covers tool payloads only, so it undercounts. When two processes drain one conversation and one records the report, the other stops estimating at its next save. The session file keeps the estimate apart from exact cost. A self-report recorded for a Cursor or Windsurf conversation no longer retires earlier estimates, since it covers one response. The engine already treats self-reports for its own session this way.
