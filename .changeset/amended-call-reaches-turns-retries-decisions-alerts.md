---
'@newrelic/preflight': patch
---

A tool call whose outcome changes after Preflight first counted it now shows its final outcome in turn analysis, retry detection, the decision tree and local `tool.failure` alerts. This happens when a failure report follows a success for the same call, or when a late post completes a call that had timed out. Before, `nr_observe_get_turn_analysis` listed the call with its first outcome, a run of failing commands that included it raised no retry alert, the decision branch it resolved kept its first outcome, and a `tool.failure` alert counted it as a success. A `--stdio` engine that holds a call until it adopts its session now replays the call's final outcome too. A repeated report with the same outcome changes nothing. Events already sent still keep the first outcome. A retry alert the final outcome calls for is raised at that tool's next call. A recovery decision after the call is recorded only if the change arrives before the next call.
