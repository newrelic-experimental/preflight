---
'@newrelic/preflight': patch
---

**Adding a shared tier no longer makes it the primary tier unless you ask.** `preflight install --tier-file` adds a tier last so your own account stays primary. On a config with no account of its own (a new machine, `{"mode":"local"}`, or a config with no key), the added tier was the only `nr` tier, so it became the primary tier and received your audit log entries (tool names, file paths, commands) whatever its `eventTypes` said. Install now stops before writing any file and says why. Pass `--license-key` to add your own account in the same run, or `--tier-position first` to make the tier primary on purpose, and install then says the tier is primary. The setup wizard follows the same rule. A tier file whose `licenseKeyCommand` does not start with an absolute path is now rejected by install, and `preflight validate` reports it, instead of passing both and then stopping the server at start.
