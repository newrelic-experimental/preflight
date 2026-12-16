---
'@newrelic/preflight': patch
---

`preflight doctor` now checks that the host Preflight actually sends to is reachable. The "NR reachable" line used to probe the US production host whatever your config said, so it passed for setups using `collectorHost` (such as `staging`), an EU or gov license key, or a tier with its own `collectorHost`. It now probes each tier's resolved host and names it in the result.
