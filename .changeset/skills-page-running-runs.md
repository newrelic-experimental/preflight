---
'@newrelic/preflight': minor
---

The Skills page now lists a skill run as soon as its session is saved, instead of only once its outcome is known. A run in progress is the top row of the skill's newest runs, with its tool calls, errors and cost so far and when it started. It reads "Running" while its agent is still working, then "Awaiting outcome" until the next prompt or skill shows how it went. A skill with no finished run yet still appears in the Skills table (for example "0 finished · 1 in progress"), so a skill link from the usage panel on Today or History no longer opens an empty page while you are running that skill. Outcomes and cost per run still count finished runs only.
