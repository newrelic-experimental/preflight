---
'@newrelic/preflight': minor
---

Preflight now keeps each finished skill run in your local session history: its outcome, whether the model reported that outcome or Preflight inferred it, the version of the skill file it ran, and its cost and tokens. A new dashboard API route, `GET /api/skills`, summarizes the last N days (`?days=`, 30 by default, up to 90) per skill: runs, sessions that used it, cost per run, and the outcome mix split into reported and inferred. Add `?skill=<name>` for one skill's newest runs and a breakdown by skill file version. A run appears once its outcome is known and the session is next saved. This works in local mode too, with no New Relic account. Outcome notes are never stored.
