---
'@newrelic/preflight': patch
---

An engine that picks up its session from an ancestor process's breadcrumb, such as a Kiro server started under the same tmux server as an older Claude Code session, no longer stamps its own platform, session name, repository or "completed" outcome onto that session's checkpoints. Until its own hooks confirm the session, its checkpoints carry only the usage it recorded, so a session that belongs to another host is no longer relabelled or marked completed when the engine corrects its session id.
