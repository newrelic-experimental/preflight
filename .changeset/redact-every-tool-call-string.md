---
'@newrelic/preflight': patch
---

Preflight now strips API keys and tokens from every text attribute it sends on a tool call, and from the agent name on a sub-agent run. Before, only a fixed list of attributes was cleaned, so a key in a sub-agent's name, an Edit error message, or a few other fields reached New Relic as written. If you pasted a key into a sub-agent name or saw one echoed in an edit error, rotate it and delete the affected events from your account.
