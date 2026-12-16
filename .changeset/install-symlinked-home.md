---
'@newrelic/preflight': patch
---

`preflight install` no longer refuses to write its config files when your home directory or project folder is reached through a symlink (for example a temporary HOME under macOS `/var`, which points to `/private/var`). Writes that a symlink would redirect outside your home directory or project are still refused.

A HOME set to an empty string no longer turns the write check off: it now resolves to the current directory, so a write outside it is refused.
