---
'@newrelic/preflight': patch
---

A tool call whose outcome changes after Preflight first counted it now changes everywhere it was counted. This happens when a failure report follows a success for the same call, or when a late post completes a call that had timed out. Before, the saved session kept the first outcome in its timeline entry, its test and build pass counts, and its quality signals, while the success rate showed the final one. The quality signals that depend on the amended call also follow: a Read of a file whose edit turned out to fail counts as a backtrack, and a re-edit after a test that turned out to fail counts as a self-correction. A repeated report with the same outcome changes nothing.
