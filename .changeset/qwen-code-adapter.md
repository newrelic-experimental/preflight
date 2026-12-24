---
'@newrelic/preflight': minor
---

Preflight now supports Qwen Code. Its hooks record Qwen's file, shell, search and subagent tool calls under Preflight's names, for example `read_file` as Read, `edit` as Edit and `run_shell_command` as Bash. Tools with no Preflight equivalent keep their Qwen names. Cost is estimated from the size of each call's input and output, because Qwen Code's hooks report no output tokens. The Preflight MCP server recognizes Qwen Code from the environment Qwen gives it. The hooks do not, so the hook command needs the `MCP_CLIENT=qwen-code` prefix. See the Qwen Code section of `docs/ADAPTERS.md` for setup.
