---
'@newrelic/preflight': patch
---

Preflight now strips API keys and tokens from every text value it sends off your machine. Before, each event, metric and log entry cleaned only a fixed list of fields, so a key in a sub-agent's name, an Edit error message, a tool name, or a model name could reach New Relic as written. Now every string is cleaned in one place for events, metric attributes and audit log entries, and again for the records the homelab forwarder posts, the OpenTelemetry payloads the proxy's OTLP receiver forwards, and the tool-call and task spans. A name that merely contains `sk-` inside a word, such as `acme/task-management-service-api` or an MCP server called `risk-engine`, is no longer cut to `…[REDACTED]`; keys that start with `sk-` are still redacted. If you pasted a key into a sub-agent name, a tool argument or a model name, or saw one echoed in an edit error, rotate it and delete the affected events and metrics from your account.
