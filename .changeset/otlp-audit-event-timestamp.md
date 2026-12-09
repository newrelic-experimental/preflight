---
'@newrelic/preflight': patch
---

Audit events sent over OTLP (`transport` set to `otlp` or `both`) now carry their real time. They were stamped about three weeks in the future because the audit timestamp, in epoch seconds, was read as milliseconds.
