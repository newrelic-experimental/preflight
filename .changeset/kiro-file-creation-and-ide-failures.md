---
'@newrelic/preflight': patch
---

A file Kiro creates is now counted as modified, and a call the Kiro IDE reports as failed, such as a read of a missing file, is now recorded as a failure, so it shows up in the failure and retry metrics.
