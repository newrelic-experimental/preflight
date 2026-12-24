# Recorded VS Code agent-host session

A real Agent-mode chat in VS Code 1.146.0 (Copilot Chat built into the app, `copilotcli` provider), reduced to the rows that hold token usage. It is JSON, not a binary database: the file is easy to diff and to leak-check, and `writeAgentHostDatabases()` in `agent-host-fixture.ts` builds the two SQLite files from it with the DDL the real files used.

| Part of the fixture | Real source                                                       |
| ------------------- | ----------------------------------------------------------------- |
| `agentHost`         | `User/globalStorage/agent-host.db`, table `sessions_v2`           |
| `sessionDb`         | `agentSessionData/<session id>/session.db`, `turns`, `turn_usage` |
| `cliSessionStore`   | `~/.copilot/session-store.db`, `assistant_usage_events`           |
| `hookEvents`        | a repository-level `.github/hooks` file the chat ran under        |

`agent-host-fixture.test.ts` states each finding the recording supports as an assertion.

## Recording another one

1. In a scratch workspace outside this repo that holds nothing private, add a `.github/hooks/*.json` file whose commands run the recorder from `test/fixtures/platforms/README.md`.
2. Open the folder in VS Code and run the chat. Wait for it to finish.
3. `npm run capture:agent-host -- --session <agent-host session id> --hooks <recorder dir> --vscode-version <v> --cli-version <v> --scenario <name> --description "..." [--vscode-user-data-dir <dir>] [--copilot-home <dir>]`. `--vscode-user-data-dir` is VS Code's user data directory, the one holding `User/` and `agentSessionData/`: `~/Library/Application Support/Code` on macOS (the default), `~/.config/Code` on Linux and `%APPDATA%\Code` on Windows ([VS Code docs](https://code.visualstudio.com/docs/configure/command-line#_advanced-cli-options)). Only the macOS layout has been recorded. `--copilot-home` defaults to `~/.copilot`; pass it when `COPILOT_HOME` moves it.

The script copies each database (with its `-wal` and `-shm` files) to a temporary directory, opens only the copies read-only, and builds the database output from an allowlist of fields, so chat text, paths and quota data from the databases never reach disk. The hook payloads are the exception: they pass through the platform corpus sanitizer and are kept whole, prompts and tool output included. Record from a scratch workspace holding nothing private, and read `hookEvents` before committing. It then runs the shared leak check and throws if an original id or machine-specific text is left. Read the file before committing it.
