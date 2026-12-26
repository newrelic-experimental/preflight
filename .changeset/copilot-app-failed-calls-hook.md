---
'@newrelic/preflight': patch
---

The GitHub Copilot app setup instructions now register a `PostToolUseFailure` hook. The app reports some failed tool calls, such as a read of a missing file or an unknown skill, only through that hook, so with the old instructions those calls never finished in Preflight. If you set up the app before this release, add the `PostToolUseFailure` entry from the setup instructions to `~/.copilot/hooks/preflight.json`.
