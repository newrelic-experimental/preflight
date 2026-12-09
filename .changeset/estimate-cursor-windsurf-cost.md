---
'@newrelic/preflight': minor
---

**Cursor and Windsurf conversations are now saved with an estimated cost.** They were saved with no cost, because no engine resolves their session and the session rollup that saves them had no estimate. Preflight now estimates each of their tool calls from the size of its input and output, at about 4 characters per token, priced at the configured model, until the conversation's first exact token report. The estimate covers tool payloads only, so it undercounts, except that a Windsurf read counts the whole file even when the agent read part of it. When two processes drain one conversation and one records the report, the other stops estimating at its next save. If the session store cannot be read, the rollup keeps estimating and checks again at its next save. The session file keeps the estimate apart from exact cost.

On every platform, a self-report that the session rollup records no longer retires byte estimates saved for the same session, so the saved cost keeps them, as the engine already does for its own session.
