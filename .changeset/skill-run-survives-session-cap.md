---
'@newrelic/preflight': patch
---

A skill run that is still open no longer loses its label when 50 other sessions become active. A long-running `--local` dashboard watches every session on the machine, so on a busy machine the run's later tool calls and turns were counted under no skill. They now stay with the run, for up to 1,000 sessions whose runs are open at the same time.
