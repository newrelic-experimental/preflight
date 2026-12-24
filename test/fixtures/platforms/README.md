# Recorded platform payloads

Real hook payloads captured from each platform's own hook runner, sanitized, and committed so adapter, collector and watcher tests read the same capture instead of hand-written literals.

`<platform>/<scenario>.json` holds `meta` (tool version, surface, capture date), `hookEnvNames` (names only) and the ordered `events`, each a `{hook, payload}`. Load one with `loadPlatformFixture()` from `platform-fixture.ts`. `hookStdin(event)` returns the exact text a hook runner pipes to `preflight-collector`.

Kiro CLI runs one of two agent engines, and their hook payloads differ, so they are filed apart: `kiro-cli` holds engine v3 (`PascalCase` events) and `kiro-cli-v2` holds engine v2 (`camelCase` events). Headless, `--trust-all-tools` selects v3 and `--agent-engine v2` selects v2.

Copilot CLI sends one of two payload shapes depending on where its hooks file lives, so those are filed apart too: `copilot-cli-pascal` is a user-level hooks file (`$COPILOT_HOME/hooks/`) with `PascalCase` event names, which is what `preflight install --copilot` writes by default, and `copilot-cli` is a repository-level file (`.github/hooks/`).

| Scenario                                                                          | `kiro-cli` (v3) | `kiro-cli-v2` | `copilot-cli-pascal` | `copilot-cli` | `kiro-ide` |
| --------------------------------------------------------------------------------- | --------------- | ------------- | -------------------- | ------------- | ---------- |
| `read-shell-failed-read` (read, shell, missing)                                   | 3.12.1          |               | 1.0.124              | 1.0.118       | 1.7.43     |
| `read-shell` (read, shell)                                                        |                 | 3.10.2        |                      |               |            |
| `write-edit-list` (create, edit, list)                                            | 3.12.1          | 3.12.1        | 1.0.124              | 1.0.124       | 1.7.43     |
| `read-line-range` (offset and limit read, shell search, second such read)         |                 |               |                      |               | 1.7.76     |
| `str-replace-multi-line` (read, then replace two adjacent lines)                  |                 |               |                      |               | 1.7.76     |
| `str-replace-empty` (delete a line with an empty replacement)                     |                 |               |                      |               | 1.7.76     |
| `mcp-tool` (local stdio MCP server)                                               | 3.12.1          | 3.10.2        | 1.0.124              | 1.0.124       |            |
| `subagent` (delegated directory listing)                                          | 3.12.1          | 3.10.2        | 1.0.124              | 1.0.124       |            |
| `parallel-subagents` (two subagents started in one step)                          | 3.12.1          |               |                      |               |            |
| `subagent-nested-session` (3.10.2 subagent with a nested `SessionStart`)          | 3.10.2          |               |                      |               |            |
| `parallel-subagents-nested-session` (3.10.2, two subagents in one step)           | 3.10.2          |               |                      |               |            |
| `denied` (shell command refused by a deny rule)                                   |                 |               | 1.0.124              | 1.0.124       |            |
| `installed-project-file` (file `preflight install --copilot --project` writes)    |                 |               | 1.0.124              |               |            |
| `shell-nonzero-exit` (shell command exiting 3, then 0)                            |                 |               | 1.0.125              | 1.0.125       |            |
| `shell-grep-no-match` (write, then grep that matches nothing)                     |                 |               | 1.0.127              | 1.0.127       |            |
| `shell-unfinished-killed-background` (still running, killed, background)          |                 |               | 1.0.125              |               |            |
| `shell-pr-create` (`gh pr create`, then the same command failing)                 |                 |               | 1.0.127              | 1.0.128       |            |
| `skill-and-steering-load` (steering, then skill)                                  | 3.12.1          |               |                      |               |            |
| `skill-and-steering-load-pres-first` (3.10.2, both loads open before either post) | 3.10.2          |               |                      |               |            |
| `shell-exit-codes` (grep with no match, echo, missing command)                    | 3.13.0          |               |                      |               | 1.7.61     |
| `skill-slash-command` (skill run with `/<name>`)                                  | 3.12.1          |               |                      |               |            |

Kiro IDE (`kiro-ide`) is filed apart too, because its payloads differ from Kiro CLI's. The first two IDE scenarios were recorded in one chat session on 2026-12-17, from workspace `.kiro/hooks/*.json` files for `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop` and `SessionStart`, and split at the `Stop` event between the two prompts. `read-line-range` was recorded on 1.7.76 on 2026-12-22: Kiro IDE sent numeric `offset` and `limit` there, where the 1.7.43 recordings send null. `str-replace-multi-line` and `str-replace-empty` were recorded the same day on 1.7.76: Kiro IDE sent a multi-line `oldStr` and `newStr`, and an empty `newStr` to delete a line. Kiro IDE reported having no grep or search tool, so a search call was not recorded. Every capture is dated 2026-12-10 except the two skill scenarios, which are dated 2026-12-11, `installed-project-file`, which is dated 2026-12-13, `parallel-subagents` and the two shell exit scenarios, which are dated 2026-12-15, and `shell-pr-create`, which is dated 2026-12-17. In `shell-pr-create` the repository name is replaced with a placeholder, and the second `gh pr create` exits 1 with the existing PR's URL in its text. The tools update themselves, so each capture run checked the tool version before and after and the file records the version it ran on. Kiro v2 would not attempt the missing-file read, so it has no failed-read fixture. Kiro ran an untrusted shell command without refusing it in headless mode, so Kiro has no denied fixture. The two skill scenarios were recorded on engine v3 only, from a workspace `.kiro/hooks/*.json` file; engine v2 was not recorded loading a skill.

Devin CLI (`devin-cli`) holds five scenarios, all recorded on 3000.18.2, four on 2026-12-23 and `failed-edit-denied-shell` on 2026-12-24: `read-edit-shell` (read a file, edit it, run a shell command), `failed-shell-missing-read` (a read of a missing file, which sends no `PostToolUse`, and a shell command that exits 1 with `success: true`), `subagent-read` (a `run_subagent` call around the subagent's own read), `mcp-tool` (a call to a project-scoped stdio echo server, preceded by `mcp_list_tools`) and `failed-edit-denied-shell` (an edit whose text is not in the file, which sends no `PostToolUse`, and a shell call rejected for approval in non-interactive mode, which sends `PreToolUse` and `PermissionRequest` and no `PostToolUse`). The first four were recorded headless with `devin --permission-mode dangerous -p`, and `failed-edit-denied-shell` with `devin -p` in the default permission mode, which rejects a call that needs approval when it cannot ask. All were recorded in a scratch project whose `.devin/hooks.v1.json` registered every event and whose `.devin/config.json` turned every `read_config_from` import off. The version was checked before and after the run. The Devin payloads carry no `cwd`, so the capture script takes `--project-dir` to scrub the project path.

Devin Desktop (`devin-desktop`, surface `app`) holds `read-edit-shell`, recorded on Desktop 3.18.2 on 2026-12-23 in a Devin Local chat, in a scratch workspace holding both a `.devin/hooks.v1.json` and a legacy `.windsurf/hooks.json` that registered every documented legacy event (`pre_read_code` and the rest). Only the Devin hooks fired. Cascade cannot be started in Devin Desktop, so no Cascade run exists. The `SessionStart` was recorded when the folder opened, before the prompt, in the same session. Four more scenarios were recorded on Desktop 3.18.2 on 2026-12-24 from one chat, with `MCP_CLIENT=devin` in front of the hook command, and split at each prompt's `Stop`: `failed-shell-missing-read` (the missing-file read gets a `PostToolUse` with `success: false` here, three calls overlap, and one shell call asks for approval), `subagent-read`, `mcp-tool` (the MCP call asks for approval) and `denied-shell` (approval denied, so no `PostToolUse`). `MCP_CLIENT` appears in the hook environment of these four, which shows the prefix takes effect on Desktop. `failed-edit` was recorded later the same day in a new chat: an edit whose text is not in the file sends `PreToolUse` and no `PostToolUse`. The first attempt at it, which only asked the agent to edit, did not make the agent call the edit tool; the prompt that worked told it to use the edit tool and not to read the file first.

## What the captures show

- **Kiro CLI v3** sends the same `session_id`/`hook_event_name`/`tool_name`/`tool_input`/`tool_response` shape as Kiro IDE, with `PascalCase` event names. From 3.12.1 every pre and post carries a `tool_use_id` (`call_…`), the same on the pre and the post of a call, and a post carries `tool_response_details` with `success`. A call the model starts itself, such as a skill load requested in prose, carries a `tooluse_…` id instead of a `call_…` one (`skill-and-steering-load`). The 3.10.2 engine v3 recordings that carried neither were replaced. A failed read arrives as an ordinary `PostToolUse` whose `tool_response` is the error text, with `tool_response_details.success` false from 3.12.1, so Kiro has no failure hook. Kiro CLI v2 sends no id and no `tool_response_details`, checked on 3.12.1. The hook process sees `KIRO_SESSION_ID`. `execute_bash` carries `run_in_background` on 3.8.1, but on 3.10.2 the main agent sends `start_in_background` while a subagent still sends `run_in_background`, so one release sends both names. MCP tools are named `mcp_<server>_<tool>`, and a `tool_load` meta call comes first. A subagent call (`invoke_sub_agent`) nests its own `UserPromptSubmit` under the parent session id, and on 3.10.2 a `SessionStart` too (`subagent-nested-session`, `parallel-subagents-nested-session`).
- **Kiro IDE** (1.7.43) sends the Kiro CLI v3 envelope with `PascalCase` event names, and, unlike the CLI, a `tool_use_id` on every pre and post of a call (`call_…`). A post adds `tool_response_details` with `success`, the content, and a structured `result` (`exit_code` for a shell call). `UserPromptSubmit` carries the prompt text, and `SessionStart` arrived after the first `UserPromptSubmit`. `KIRO_SESSION_ID` and `KIRO_TRUST_CLASSIFIER_MODE` reach the hook process. A read of a missing file arrives as an ordinary `PostToolUse` with `tool_response_details.success: false`.
- **Devin CLI** (3000.18.2) sends a Claude-shaped envelope with `PascalCase` event names: `hook_event_name`, `session_id` (a word pair, not a UUID), `prompt_id` (per prompt, absent from `SessionStart`), `tool_name`, `tool_input`, and a `tool_use_id` (`call-…`) that matches on the pre and post of a call. Tool names are lowercase and differ from Claude Code's: `read` (`file_path`), `edit` (`file_path`, `old_string`, `new_string`) and `exec` (`command`). `PostToolUse` adds `tool_response` as `{success, output, error}`; a shell call's exit code appears only as `Exit code: N` in the `output` text. `SessionStart` has `source`, `UserPromptSubmit` has `prompt`, `Stop` has `last_assistant_message`, and `SessionEnd` has `reason`. The hook process sees `DEVIN_PROJECT_DIR` and `DEVIN_TRACEPARENT`.
- **Devin Desktop** (3.18.2) sends the Devin CLI payloads unchanged (same envelope, tool names and `tool_response`), and adds a `SessionTitle` event with `title` and `prompt`. It reported the same build commit as the CLI. The hook process sees `DEVIN_PROJECT_DIR` and other `DEVIN_*` names, plus `WINDSURF_CODEIUM_DIR`, `WINDSURF_EXT_HOST_PID`, `WINDSURF_HOST_API_SERVER_URL` and `WINDSURF_IDE_TYPE`; `WINDSURF_SESSION_ID` and `WINDSURF_CONTEXT_ID`, which the former Windsurf adapter detected on, were not among them. A legacy hooks file registering all twelve legacy events fired none of them, in the workspace (`.windsurf/hooks.json`), the user directory (`~/.codeium/windsurf/hooks.json`) and the macOS system directory (`/Library/Application Support/Windsurf/hooks.json`), checked in a second chat opened after the user and system files were in place. A shell call's `tool_input` carried only `command` in the first run and also `workdir` in the second, so `workdir` is optional.
- **Kiro CLI v2** names events in `camelCase` (`preToolUse`) and adds `tool_tags`. Tools are `read` (with an `operations` array), `write`, `shell` and `subagent`, each `tool_input` holds a `__tool_use_purpose` field, and `tool_response` is `{items: [...]}`. MCP tools are named `@<server>/<tool>`.
- **Copilot CLI with a user-level hooks file** (`copilot-cli-pascal`) sends the Claude-shaped envelope: `hook_event_name`, `session_id`, `tool_use_id`, `tool_name` already canonical (`Read`, `Bash`, `Write`, `Edit`, `Glob`, `Agent`), `tool_input`, and `tool_result` or `error`. MCP tools keep their own name, `<server>-<tool>`. A subagent runs under its own `session_id` and adds `agent_id`, `agent_type` and `parent_agent_id`. `Stop` carries a `transcript_path`. A call a deny rule refuses fires `PreToolUse` and never a post event.
- **Copilot CLI with a repository-level hooks file** (`copilot-cli`) sent `camelCase` fields, whatever the casing of the event names in the file. A `PascalCase` repository-level file was also tried on 1.0.124 and sent the same `camelCase` payload. The payload has `camelCase` fields (`sessionId`, `toolCallId`, `toolName`, `toolArgs`, then `toolResult` or `error`) and its payload does not name its own event. The `hook` label in these files is inferred from which fields are present (`hookLabelSource: inferred-from-payload-shape`). A failed call arrives as `postToolUseFailure` with an `error` string. A call a deny rule refuses fires `preToolUse` and never a post event. MCP tools are named `<server>-<tool>`, and a subagent is the `task` tool. Parallel tool calls fire their pre-hooks before any post-hook.
- **The repository-level file `preflight install --copilot --project` writes** (`installed-project-file`, filed under `copilot-cli-pascal`) uses `"type": "command"` entries with `PascalCase` event names, and Copilot CLI 1.0.124 fired them all: two `PreToolUse` and two `PostToolUse` calls for a shell command and a read. Its payload is the `snake_case` Claude-shaped one (`hook_event_name`, `tool_name`, `tool_input`, `tool_result`), not the `camelCase` shape the `bash` entries in a repository-level file get. The hook label comes from `hook_event_name`, so `hookLabelSource` is `payload`. `SessionStart`, `Stop` and `PostToolUseFailure` did not fire in that run, because the installed file has no entry for the first two and the run had no failing call.
- `COPILOT_ALLOW_ALL` in the Copilot env list came from the capture run, not from Copilot. Copilot skips repository hooks in a folder it does not trust, and that variable trusts the folder for one run.

## Checking for drift

The tools update themselves, so the corpus can go stale. With Kiro CLI and Copilot CLI installed and logged in, run:

```bash
npm run capture:platforms -- --check
```

It runs one real turn per surface (Kiro engine v3, Kiro engine v2, Copilot with a user-level hooks file, Copilot with a repository-level `bash` hooks file) that creates, edits and lists a file, records the hook payloads in a scratch directory, sanitizes them, and compares their shape with that surface's `write-edit-list` fixture. Shape means field paths and value types, never values. It is manual because it needs both tools, a login and real model calls. Each turn can take a minute or two.

- `OK` means the shape matches. `DRIFT` lists each hook and tool whose fields changed, and a tool that vanished or appeared. `FAILED` means no hook fired or the sanitizer found a leak. `SKIPPED` means the tool is not installed. Exit code is 1 on drift or failure, 2 when only skips, 0 otherwise.
- The output shows the tool version before and after the turn, since a tool can update mid-run.
- A tool argument the model leaves out, or sets to null in one run, is not drift. A renamed argument is.
- `--only <label>` runs one surface (`kiro-v3`, `kiro-v2`, `copilot-user`, `copilot-repo`). `--corpus <dir>` compares against another copy of the corpus, which is how to confirm the check fails when a recorded shape is altered.
- The model picks the tools, so a run that took a different path can report a tool as missing or new. Run it again before treating that as drift. Real drift repeats.

When it reports real drift, record a new fixture as below and update the adapter.

## Recording a new fixture

1. Make a hook command that writes `{argv, envNames, stdin}` to one file per call, named `<epoch-ms>-<pid>.json`. The recorder used for these captures:

   ```js
   import { readFileSync, writeFileSync } from 'node:fs';
   const stdin = readFileSync(0, 'utf8');
   const envNames = Object.keys(process.env)
     .filter((k) => /^(KIRO|COPILOT|DEVIN|WINDSURF|MCP_CLIENT|NEW_RELIC_AI)/i.test(k))
     .sort();
   writeFileSync(
     `${process.env.PF_CAPTURE_DIR}/${Date.now()}-${process.pid}.json`,
     JSON.stringify({ argv: process.argv.slice(2), envNames, stdin }),
   );
   ```

2. Register it as the hook command in a scratch project, outside this repo, so your real config stays untouched. For Kiro CLI that is a `.kiro/agents/<name>.json` with `hooks` for `agentSpawn`, `userPromptSubmit`, `preToolUse`, `postToolUse` and `stop`, run with `kiro-cli chat --no-interactive --trust-all-tools --agent <name> "<prompt>"`. For the user-level Copilot CLI shape, set `COPILOT_HOME` to a scratch directory (auth survives) and put the hooks file in its `hooks/` directory, with `PascalCase` event names and `"type": "command"` entries. For the repository-level shape it is `.github/hooks/<name>.json` with `{"version":1,"hooks":{"preToolUse":[{"type":"command","bash":"<recorder>"}], ...}}`, run with `COPILOT_ALLOW_ALL=true copilot -p "<prompt>"`.
3. Build the fixture:

   ```bash
   npx tsx scripts/capture-platform-fixtures.ts --from <capture-dir> --platform kiro-cli \
     --surface cli --tool-version 3.8.1 --scenario read-shell-failed-read \
     --description "Read a file, append a line with a shell command, then read a missing file"
   ```

   The script swaps paths, session ids, tool-call ids and timestamps for fixed values, runs `redactSecrets()` over every string, and fails if a home path or email address is still there. Read the output before committing it. Redaction is pattern-based, and a prompt or file the model read could hold anything.

`platform-fixture.test.ts` checks every committed fixture for leaked paths, leaked addresses, anything `redactSecrets()` would still change, a single session id, and a detector-only env list.

## Live hook smoke test

The corpus proves what each tool sends. To prove the built collector turns it into a session, run, with Kiro CLI and Copilot CLI installed and logged in:

```bash
npm run build:server
npm run smoke:platforms
```

It starts a local Preflight under a throwaway `HOME` and storage directory with no New Relic key, runs one real turn per tool that creates, edits and lists a file with the built collector as the hook command, and checks the persisted session: the platform stamp, the three calls, the written file recorded as modified, and no harvest or ingest log lines. The tools themselves run under your real `HOME` so their logins work, and only the hook commands see the throwaway one. It runs Kiro and Copilot with a user-level hooks file and with a repository-level file of `bash` entries, the shape that sends `camelCase` payloads and raw tool names. The file `preflight install --copilot --project` writes uses `command` entries and gets the user-level payload. Pass `--only kiro` or `--only copilot` for one tool (or `--only copilot-user` or `--only copilot-repo` for one hooks file), and `--port` if 7795 is taken. It exits 1 if any check fails.
