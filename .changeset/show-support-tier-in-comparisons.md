---
'@newrelic/preflight': minor
---

`nr_observe_get_platform_comparison`, `nr_observe_get_weekly_summary` and the weekly digest's per-platform breakdown now show each platform's support tier (supported, community or deprecated), so you can read a number from a community or winding-down platform with that in mind. The comparison tool adds a `support_tier` field to each platform, the weekly summary adds `supportTier` to each `perPlatform` entry, and the digest labels each platform with its tier. The comparison tool and the digest add a caveat when the compared platforms have different tiers. A platform name Preflight does not recognize shows as `unknown`.
