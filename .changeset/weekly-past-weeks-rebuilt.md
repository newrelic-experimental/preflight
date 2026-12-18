---
'@newrelic/preflight': patch
---

Past weeks in the weekly summary now show the whole week. A week saved before it ended, or by an older version of the totals, used to keep those totals for good. It is now rebuilt once, an hour after the week ends, for the dashboard's weekly view, personal insights and `nr_observe_get_weekly_summary`. A week that started longer ago than `retainSessionsDays` keeps its saved totals, because some of its sessions may already be deleted.
