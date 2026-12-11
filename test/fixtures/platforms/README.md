# Recorded platform payloads

Real hook payloads captured from each platform's own hook runner, sanitized, and committed so adapter, collector and watcher tests read the same capture instead of hand-written literals.

`<platform>/<scenario>.json` holds `meta` (tool version, surface, capture date), `hookEnvNames` (names only) and the ordered `events`, each a `{hook, payload}`. Load one with `loadPlatformFixture()` from `platform-fixture.ts`. `hookStdin(event)` returns the exact text a hook runner pipes to `preflight-collector`.

| Fixture                              | Tool                | Captured   |
| ------------------------------------ | ------------------- | ---------- |
| `kiro-cli/read-shell-failed-read`    | Kiro CLI 3.8.1      | 2026-12-10 |
| `copilot-cli/read-shell-failed-read` | Copilot CLI 1.0.118 | 2026-12-10 |
| `kiro-cli/skill-and-steering-load`   | Kiro CLI 3.10.2     | 2026-12-11 |
| `kiro-cli/skill-slash-command`       | Kiro CLI 3.10.2     | 2026-12-11 |

The first two run one prompt that reads a file, appends a line with a shell command, then reads a file that does not exist. The two skill fixtures use the V3 engine (`--v3`), which is the only one that fired hooks, with hooks from a workspace `.kiro/hooks/*.json` file.

## What the captures show

- **Kiro CLI** sends the same `session_id`/`hook_event_name`/`tool_name`/`tool_input`/`tool_response` shape as Kiro IDE, with `PascalCase` event names and no `tool_use_id`. A failed read arrives as an ordinary `PostToolUse` whose `tool_response` is the error text, so Kiro has no failure hook. The hook process sees `KIRO_SESSION_ID`. `execute_bash` carries `{command, description, cwd, run_in_background, timeout}`.
- **Copilot CLI** sends `camelCase` fields (`sessionId`, `toolCallId`, `toolName`, `toolArgs`, then `toolResult` or `error`) and its payload does not name its own event. The `hook` label in these files is inferred from which fields are present (`hookLabelSource: inferred-from-payload-shape`). A failed call arrives as `postToolUseFailure` with an `error` string. Parallel tool calls fire their pre-hooks before any post-hook.
- `COPILOT_ALLOW_ALL` in the Copilot env list came from the capture run, not from Copilot. Copilot skips repository hooks in a folder it does not trust, and that variable trusts the folder for one run.

## Recording a new fixture

1. Make a hook command that writes `{argv, envNames, stdin}` to one file per call, named `<epoch-ms>-<pid>.json`. The recorder used for these captures:

   ```js
   import { readFileSync, writeFileSync } from 'node:fs';
   const stdin = readFileSync(0, 'utf8');
   const envNames = Object.keys(process.env)
     .filter((k) => /^(KIRO|COPILOT|MCP_CLIENT|NEW_RELIC_AI)/i.test(k))
     .sort();
   writeFileSync(
     `${process.env.PF_CAPTURE_DIR}/${Date.now()}-${process.pid}.json`,
     JSON.stringify({ argv: process.argv.slice(2), envNames, stdin }),
   );
   ```

2. Register it as the hook command in a scratch project, outside this repo, so your real config stays untouched. For Kiro CLI that is a `.kiro/agents/<name>.json` with `hooks` for `agentSpawn`, `userPromptSubmit`, `preToolUse`, `postToolUse` and `stop`, run with `kiro-cli chat --no-interactive --trust-all-tools --agent <name> "<prompt>"`. For Copilot CLI it is `.github/hooks/<name>.json` with `{"version":1,"hooks":{"preToolUse":[{"type":"command","bash":"<recorder>"}], ...}}`, run with `COPILOT_ALLOW_ALL=true copilot -p "<prompt>"`.
3. Build the fixture:

   ```bash
   npx tsx scripts/capture-platform-fixtures.ts --from <capture-dir> --platform kiro-cli \
     --surface cli --tool-version 3.8.1 --scenario read-shell-failed-read \
     --description "Read a file, append a line with a shell command, then read a missing file"
   ```

   The script swaps paths, session ids, tool-call ids and timestamps for fixed values, runs `redactSecrets()` over every string, and fails if a home path or email address is still there. Read the output before committing it. Redaction is pattern-based, and a prompt or file the model read could hold anything.

`platform-fixture.test.ts` checks every committed fixture for leaked paths, leaked addresses, anything `redactSecrets()` would still change, a single session id, and a detector-only env list.
