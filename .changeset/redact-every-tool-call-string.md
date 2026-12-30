---
'@newrelic/preflight': patch
---

Preflight now strips API keys and tokens from every text attribute it takes from a tool call's input and output, and from the name, type and model of a sub-agent run. Before, only a fixed list of attributes was cleaned, so a key in a sub-agent's name, an Edit error message, or a few other fields reached New Relic as written. If you pasted a key into a sub-agent name or saw one echoed in an edit error, rotate it and delete the affected events from your account.
