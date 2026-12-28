---
'@newrelic/preflight': patch
---

The Weekly Cost per PR widget on the Adoption and Cost dashboard now counts only each week's own spend and pull requests for a session that is active in more than one week. Before, a session's running totals were counted in full in every week it was active, so a week with a long-running session read far too high. The metrics reference now says how to read a cumulative gauge within one time bucket.
