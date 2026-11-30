---
'@newrelic/preflight': minor
---

Session cost and tokens now count each API call exactly once. Every usage is recorded under the call's own id (the transcript message id, Copilot's response id, the Copilot SDK's call id, or a Cursor or Windsurf self-report's `report_id` and counts), and session files store those ids next to their totals. So a token line delivered again after a restart, a resumed or rehydrated session, and the `--local` dashboard and the session's engine both saving the same session can no longer add a call twice. Each engine's own session file now stores the ids of the calls it counted, and a session's cost is the union of those files rather than their sum, so a call two engines both counted is counted once. Byte-size estimates are now replaced by the next real report for the session even when another Preflight process read that report.

`nr_observe_report_tokens` takes a new optional `request_id`, the API response's id. A report whose id the transcript already holds is not counted again. A report without one is ignored when the session is already costed from its transcript, Copilot, the Copilot SDK, or Copilot app usage, since it cannot be told apart from a response already counted. Session files written by earlier versions keep their totals.

The unpriced and estimated-price call counts follow the same ledger, so calls from byte estimates that a real report replaced are no longer counted. Session files also keep them per day (`unpricedByDay`, `estimatedByDay`), and the dashboard's Today notice counts only today's calls for a session that crossed midnight. A session file written before this keeps counting its whole session.

When a session file written by an earlier Preflight is merged with new usage, calls made after that file was last written, or on a day that file spent nothing on, are added to its totals instead of being treated as possibly already counted. A token report read more than 48 hours late is kept out of the day buckets by the `--local` dashboard too, as it already was by the session's own engine.

Copilot app usage is named by the range of the app's counters it covers. When Preflight re-reads a range after a crash or a lost cursor, and the app has grown since, only the new growth is counted.
