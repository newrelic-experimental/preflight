---
'@newrelic/preflight': patch
---

**Instruction drift now counts each session once.** The engine added a new outcome for its session at every 30-second checkpoint, so one session counted as many sessions in `nr_observe_get_instruction_drift` and on the dashboard's `/api/instruction-drift`. When a waiting engine adopted a session that was already saved, the saved outcome counted again. Drift now holds one outcome per session id, and the newest one wins. Past the 200-session cap, the session recorded least recently is dropped first. A `--local` dashboard no longer counts its own placeholder session id, a count that grew by one at every checkpoint.
