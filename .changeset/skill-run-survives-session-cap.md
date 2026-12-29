---
'@newrelic/preflight': patch
---

A skill run no longer loses its label when 50 other sessions become active while it is still open. A long-running `--local` dashboard watches every session on the machine, so before this fix a busy machine could drop an open run, and the run's later tool calls and turns were counted under no skill. The run now keeps its label and its full cost.
