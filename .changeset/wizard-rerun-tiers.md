---
'@newrelic/preflight': patch
---

Running `preflight setup` again on a config that has tiers no longer breaks it. Switching to local mode now removes the tiers, which local mode cannot use, instead of leaving a config that fails to load. A new license key, key command or account ID is now also written to the `default` tier, so that tier no longer keeps sending with the old account.
