---
'@newrelic/preflight': patch
---

The homelab server now keeps the outcome of a tool call that two processes each drained half of. A `--stdio` engine and a `--local` dashboard on one store can each drain one half of a call, and both forward it. The server kept whichever copy arrived last, so a call that succeeded could show as a timeout. It now keeps the copy that saw the call end, as the saved session file already does, and it gets the late post that amends a timed-out call.
