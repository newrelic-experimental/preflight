---
'@newrelic/preflight': patch
---

The Devin setup steps now list `PermissionRequest` among the hook events to register. Without it, a Devin tool call that you deny is recorded as a timeout, not as rejected.
