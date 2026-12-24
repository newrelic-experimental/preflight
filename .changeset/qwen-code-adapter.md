---
'@newrelic/preflight': minor
---

Preflight now supports Qwen Code. Its hooks record every built-in tool call under Preflight's names: `read_file` as Read, `edit` as Edit, `run_shell_command` as Bash, and so on. Cost is estimated from the size of each call's input and output, because Qwen Code's hooks report no output tokens. Preflight detects Qwen Code on its own from the environment Qwen gives the processes it starts. For hook setup, see the Qwen Code section of `docs/ADAPTERS.md`: the hook command needs the `MCP_CLIENT=qwen-code` prefix.
