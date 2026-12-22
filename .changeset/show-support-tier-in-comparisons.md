---
'@newrelic/preflight': minor
---

`nr_observe_get_platform_comparison` and the weekly digest's per-platform breakdown now show each platform's support tier (supported, community or deprecated), so you can read a number from a community or winding-down platform with that in mind. The tool adds a `support_tier` field to each platform, and the digest labels each platform with its tier. Both add a caveat when the compared platforms have different tiers. A platform name Preflight does not recognize shows as `unknown`.
