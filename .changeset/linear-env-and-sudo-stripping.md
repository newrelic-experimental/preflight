---
'@newrelic/preflight': patch
---

A Bash command that starts with a long run of `NAME=value` assignments or `sudo` prefixes now classifies in time linear to its length. Before, the classifier removed those prefixes one array shift at a time, which slowed quadratically once the run passed about 10,000 tokens. With 200,000 assignments, a call took about 2.7 seconds to reach the local dashboard after its hook fired, and now takes about 0.3 seconds. Classification results do not change.
