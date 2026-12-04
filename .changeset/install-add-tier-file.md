---
'@newrelic/preflight': minor
---

`preflight install --tier-file <path>` adds a telemetry tier to your `config.json` from a JSON file, so you no longer edit `tiers` by hand. Your existing license key and account stay in place as a `default` tier that still receives every event and the aggregated gauges. The new tier is added last, so your own account stays the primary tier, or first with `--tier-position first` for an account that should receive everything including audit entries. A tier the config loader would reject is refused before anything is written. Running it again with the same tier name changes nothing, and an existing `tiers` array is kept. A `local` or unset `mode` becomes `both`. Put `licenseKeyCommand` in the tier file to keep the key out of `config.json`. It also works with `--target-user` for fleet installs.
