---
'@newrelic/preflight': patch
---

Instruction drift now counts sessions that only a `--local` dashboard observes. Each such session is saved with the hash of the instruction file it read or loaded last, so it counts once under its own project's instructions, live and after a restart. Before, these sessions had no hash and drift reported `insufficient_data` for a dashboard with no stdio engine.
