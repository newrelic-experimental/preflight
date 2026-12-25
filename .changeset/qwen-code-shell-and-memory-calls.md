---
'@newrelic/preflight': patch
---

Qwen Code shell, write, grep and subagent calls now keep their details. A shell call keeps its command, whether it looks destructive or reaches the network, and its exit code, so a failed command shows its code. A write keeps its line count, a grep its pattern and path, and a subagent call its description. The tool calls Qwen's own background memory agents make in your session, such as the auto-memory task that runs after a turn, are now discarded: they no longer count toward your calls, and their size no longer adds to the session's estimated cost, so the tokens Qwen spends on them are not shown. Gemini CLI shell, write and grep calls, which use the same tool names, keep the same input details.
