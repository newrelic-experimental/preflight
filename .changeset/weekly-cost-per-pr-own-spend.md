---
'@newrelic/preflight': patch
---

The Cost per PR (7d) and Weekly Cost per PR widgets on the Adoption and Cost dashboard now count only the spend a session added inside the window or week. Before, a session's running cost total was counted in full in every week it was active, and in the 7-day figure even when it began earlier, so a window with a long-running session read far too high. The pull request counts keep the limits the Git Metrics section lists. The metrics reference now says how to read a cumulative gauge inside one time bucket.
