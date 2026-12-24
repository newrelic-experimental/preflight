# Recorded Copilot CLI session state

The lines of `~/.copilot/session-state/<session id>/events.jsonl` from two real sessions, reduced to the `session.usage_record` events that hold token usage. Every other event keeps its type, ids and time and has an empty `data`, so the file has the shape and order a reader tails and none of the chat.

| Scenario                            | Surface               | What it shows                                                                                  |
| ----------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------- |
| `vscode-agent-tool-calls-two-turns` | VS Code 1.146 Agent   | Four calls over two turns. The call id is in `usage.apiCallId` and `usage.accounting.usageId`. |
| `terminal-single-call`              | `copilot -p`, 1.0.128 | One call. The id is only in `usage.accounting.usageId`, and `apiCallIdFromUsageId` is `true`.  |

`session-state-fixture.test.ts` checks both for leaks and cross-checks the VS Code session against the calls in `test/fixtures/agent-host`. The two calls that fixture's `turn_usage` rows name carry the same placeholder id in both (`--agent-host-session` numbers them first), and the terminal recording has its own `msg_fixture-terminal-` prefix, so no id names two different calls.

## Recording another one

1. Run a short Copilot CLI session, in VS Code or a terminal, from a scratch workspace that holds nothing private.
2. `npm run capture:session-state -- --session <session id> --surface <vscode-agent-host|terminal> --cli-version <v> --scenario <name> --description "..." [--copilot-home <dir>] [--agent-host-session <id> [--agent-session-data <dir>]]`. `--agent-session-data` defaults to the macOS path under `Library/Application Support/Code/agentSessionData`; pass `~/.config/Code/agentSessionData` on Linux or `%APPDATA%\Code\agentSessionData` on Windows (neither has been recorded).

The script reads the file in memory, keeps only the `session.usage_record` fields the schema names, and runs the shared leak check. It throws if an original id or machine-specific text is left. Read the output before committing it.
