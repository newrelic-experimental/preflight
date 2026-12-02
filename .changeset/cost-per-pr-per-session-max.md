---
'@newrelic/preflight': patch
---

The Cost per PR and Weekly Cost per PR widgets on the Adoption and Cost dashboard no longer overstate cost. They added up each session's running cost total once per minute, so a long session was counted hundreds of times. They now take each session's latest total first and then add across sessions. The PR count behind them still repeats an earlier session's pull requests on days with more than one session, so those widgets can read low. The metrics reference now says how to read the cumulative `ai.cost.*` and `ai.git.*` gauges.
