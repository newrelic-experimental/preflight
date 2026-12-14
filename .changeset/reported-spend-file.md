---
'@newrelic/preflight': minor
---

Reported spend can now come from a JSON file. Set `reportedSpendFile` in the config file to the path of a file shaped like the stored `reportedSpend` entries, `asOf` included. Its entries replace the typed-in value for their period on Today and in Settings, where they show read-only. A relative path, or a missing, invalid or oversized file, leaves the typed-in values in place, and Settings shows why. The key is config-file only, so `PATCH /api/settings` rejects it.
