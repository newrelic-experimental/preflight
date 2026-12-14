---
'@newrelic/preflight': patch
---

Copilot CLI sessions now record the files its Read, Write and Edit calls touch. Copilot sends the file as `path`, which Preflight ignored, so files modified, files read and lines changed stayed at zero for Copilot sessions even though the calls were counted.
