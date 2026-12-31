---
'@newrelic/preflight': patch
---

Session files, weekly summaries, the audit log and the dashboard (its workflow views and live session view) no longer keep an API key that appears in a tool, skill, agent or workflow name, a file path, a command or the working directory. The key is replaced with `[REDACTED]` where Preflight writes these files or serves these views, and ordinary names such as `secret:scan` are kept as they are. A session's summary file written by an earlier version is cleaned the next time that session is saved. Other files an earlier version wrote keep what they hold.
