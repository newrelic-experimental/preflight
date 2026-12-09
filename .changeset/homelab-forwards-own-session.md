---
'@newrelic/preflight': patch
---

**A homelab server now shows the calls of an engine that started before it knew its session.** An engine forwarded every call under the session id it held at startup. An engine that started before its session was known held a provisional `pending-` id, which no view shows, so the homelab server never showed those calls. A `--local` dashboard forwarded every session's calls under its own `local-` id the same way. Each call is now forwarded under the session its hook named. A call that names no session goes under the engine's session once the engine has one, and is not forwarded before that.
