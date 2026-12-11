---
'@newrelic/preflight': patch
---

An engine launched through `npx` now adopts its host's session once another engine that guessed that session moves to its own. Before, the parent-level watch skipped the session for good the first time it saw another engine holding it, so the npx engine stayed on its own wrong cwd guess and its host's later tool calls sat undrained. The npx engine adopts the session only once it sees that other engine still running and holding another session. A session whose holder exits, whether it crashes or shuts down cleanly, is still skipped, since it can belong to a neighbouring host.
