---
'@newrelic/preflight': minor
---

The Skills page now lists a skill run while it is still running, instead of only once its outcome is known. A running run is the top row of the skill's newest runs, marked "Running", with its tool calls, errors and cost so far and when it started. A skill whose only run is still going appears in the Skills table (for example "0 finished · 1 running"), so a skill link from the usage panel on Today no longer opens an empty page while you are running that skill. Outcomes and cost per run still count finished runs only.
