---
'@newrelic/preflight': patch
---

**Cursor and Windsurf conversations are now saved with an estimated cost.** They were saved with no cost, because no engine resolves their session and the dashboard that saves them had no estimate. The dashboard now estimates each of their tool calls from the size of its input and output, at about 4 characters per token, priced at the configured model, until the conversation's first exact token report. The estimate covers tool payloads only, so it undercounts. The session file keeps it apart from exact cost. A self-reported token count that the dashboard records no longer retires earlier estimates, since it covers one response. The engine already treats its own self-reports this way.
