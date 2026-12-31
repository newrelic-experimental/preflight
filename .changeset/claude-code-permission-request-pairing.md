---
'@newrelic/preflight': patch
---

A Claude Code tool call that asks for approval and never runs, such as an edit a headless run cannot get approved, is now recorded as `rejected` instead of a failed `timeout`. Claude Code's `PermissionRequest` hook sends no tool call id, so Preflight used to drop it. It now matches the request to the open call in the same session with the same tool and input. When two open calls match, the request is still dropped.
