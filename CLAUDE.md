# NR AI Coding Observability: Preflight

Flat single-package repo providing observability for AI coding assistants (MCP server + metrics engine + HTTP proxy). Source lives directly in `src/`. Foundation code (events, transport, harvest, pricing, logger) lives in `src/core/`. All telemetry flows to New Relic.

## Development Commands

```bash
npm run build              # TypeScript build
npm run build:clean        # Clean build output
npm test                   # Jest suite, everything outside src/web (maxWorkers: 1)
npm run test:web           # Vitest suite, src/web
npm run lint               # ESLint across src/, scripts/, e2e/ and the root configs
npm run format             # Prettier (write)
npm run format:check       # Prettier (check only)
```

Build directly:

```bash
npx tsc -b .
```

Run tests for a single file:

```bash
npx jest -- src/metrics/cost-tracker.test.ts
npx jest -- src/core/harvest/harvest-scheduler.test.ts
```

## Architecture

### Data Flow (MCP Server — Stdio Mode)

```
Claude Code
  │
  ├─ PreToolUse / PostToolUse hooks
  │    └─> preflight (collector-script.ts)
  │         └─> appends to buffer-<session>.jsonl (appendToHookBuffer)
  │
  └─ MCP stdio connection
       └─> NrMcpServer (server.ts)
            ├─ HookEventProcessor reads buffer.jsonl on poll interval
            │    └─> pairs pre/post → ToolCallRecord
            │         └─> feeds to all metric trackers:
            │              SessionTracker, CostTracker, TaskDetector,
            │              AntiPatternDetector, AuditTrailManager
            │
            ├─ NrIngestManager (HarvestScheduler)
            │    ├─ Events → NR Events API (every 5s)
            │    └─ Metrics → NR Metric API (every 60s)
            │
            └─ MCP Tools (queried by Claude Code)
                 ├─ nr_observe_get_session_stats
                 ├─ nr_observe_get_efficiency_score
                 ├─ nr_observe_get_cost_breakdown
                 ├─ nr_observe_get_anti_patterns
                 ├─ nr_observe_get_recommendations
                 └─ ... (tools listed below)
```

## TypeScript Conventions

### Module System

- ESM throughout (`"type": "module"` in `package.json`)
- `NodeNext` module resolution
- All internal imports use `.js` extensions (required for ESM)
- Strict mode enabled

### Type Patterns

- `interface` for public API contracts and tracker return types
- `type` for unions, intersections, and local aliases
- `readonly` on all interface fields for immutable data shapes
- `Record<string, T>` for dynamic key maps (tool breakdowns, exit code maps)

### Naming

- Files: `kebab-case.ts` (e.g., `session-tracker.ts`, `cost-tracker.test.ts`)
- Classes: `PascalCase` (e.g., `SessionTracker`, `HookEventProcessor`)
- Interfaces: `PascalCase` (e.g., `McpServerConfig`, `FullSessionSummary`)
- Functions: `camelCase` (e.g., `buildSessionSummary`, `parseToolSpecificFields`)
- Constants: `SCREAMING_SNAKE_CASE` (e.g., `DEFAULT_HARVEST_MS`, `TRACKED_METHODS`)
- Test helpers: `camelCase` with `make` prefix (e.g., `makeRecord`, `makeSummary`, `makeManager`)

### Import Order

1. Node.js builtins (`node:fs`, `node:path`, `node:crypto`)
2. External packages (`@modelcontextprotocol/sdk`, `zod`, `commander`)
3. Blank line
4. Core module imports (`./core/index.js` or `../core/index.js`)
5. Local imports (`./types.js`, `../metrics/session-tracker.js`)

### Logger Pattern

Every module creates a scoped logger at module level:

```typescript
import { createLogger } from '../core/index.js';
const logger = createLogger('module-name');
```

Logger writes to stderr as JSON. Never write to stdout (reserved for MCP stdio transport).

## Metric Tracker Pattern

Trackers in `src/metrics/` do not share one input shape — they fall into four families depending on how data reaches them:

- **Streaming push (void)** — `recordToolCall(record: ToolCallRecord): void`. The majority shape: `SessionTracker`, `TaskDetector`, `WorkflowRunTracker`, `ContextTracker`, `GitEfficiencyTracker`, and most others.
- **Streaming push (signaling)** — `recordToolCall(record: ToolCallRecord): T`, returning a value the caller acts on immediately instead of only accumulating: `TurnTracker` (returns the turn id), `RetryDetector` (returns `ThrashingAlert | null`), `SkillActivationTracker` (returns the open skill run's `SkillStamp | null`, stamped onto the record before any other tracker sees it). `TurnCostAttributor` fits this same shape but on its other input method — `recordTokenEvent(event: TokenEvent): ClosedTurn`, which returns a response turn (empty `calls`) when no tool burst claims the report — since a turn's cost closes on the token event, not the tool call.
- **Primitive accumulator** — a domain-named method taking specific values instead of a full `ToolCallRecord`, because the input is self-reported (tokens, cost) rather than a raw tool call: `ModelUsageTracker.recordUsage(model, inputTokens, outputTokens, costUsd)`, `CostTracker.recordTokenUsage(usage, model, ctx?)` / `recordEstimatedTokens(...)`, `BudgetTracker.updateCost(...)`.
- **Batch/pull analyzer** — invoked periodically over accumulated history rather than per-call: `AntiPatternDetector.analyze(toolCalls: ToolCallRecord[])`, `EfficiencyScorer.computeScore(task, antiPatterns?)` / `updateScore(...)`.

Whichever family a tracker belongs to, it still:

- Maintains internal state (maps, counters, arrays)
- Exposes a `getMetrics()` method returning a typed snapshot
- Has a corresponding `*.test.ts` file with factory helpers

### `reset()` and the `Resettable` interface

`reset(sessionId: string): void` (the `Resettable` interface, `src/metrics/tracker-contracts.ts`) has no production caller today — no dispatch loop currently calls it. It exists so a future session-boundary dispatcher can clear tracker state without type-checking against each tracker individually, and so tests can reset a tracker between cases. Trackers that implement it: `SessionTracker`, `CostTracker`, `TaskDetector`, `ModelUsageTracker`, `WorkflowRunTracker`, `AntiPatternDetector`, `TaskCompletionTracker`, `TurnTracker`, `RetryDetector`, `EfficiencyScorer`, `SkillActivationTracker`.

### Cross-tracker reads require dispatch order

`TaskDetector` reads `CostTracker.getMetrics()` at task-start and task-close to compute a per-task cost/token delta; `CostTracker` reads `SessionTracker.getMetrics().uniqueFilesWritten` for `costPerFileModified`. Both assume the read-from tracker's cumulative totals only move forward between reads — resetting one tracker independently of the other (e.g. `CostTracker.reset()` while a `TaskDetector` task is active) is logged as a warning rather than allowed to fail silently, but the delta is still clamped to 0 in that case. See the JSDoc on `TaskDetectorOptions.costTracker` and `CostTracker`'s constructor.

## Platform Adapter Pattern

Each adapter in `src/platforms/` implements `PlatformAdapter` (`types.ts`): `normalizeToolCall()`, `mapToolName()`, `getSessionMetadata()`, `getHookInstallInstructions()`, `isSupported()`. `PlatformRegistry.detect()` (`platform-registry.ts`) returns the first registered adapter whose `isSupported()` is `true` — registration order matters, and the generic MCP fallback is always registered last with `isSupported()` hardcoded `true`.

Platform capabilities are not uniform: Claude Code, Kiro, Amazon Q, Devin, Qwen Code, GitHub Copilot, and GitHub Copilot SDK expose a uniform hook shape that `src/hooks/collector-script.ts` parses into every built-in tool call (Copilot with camelCase `tool_input` keys and VS Code tool names, Qwen Code with Gemini CLI-style tool names); Cursor exposes its own platform-specific hook events, handled by dedicated branches in the same file — all eight are `full-hooks` platforms with real, automatic capture. Zed and Continue.dev have no hook/callback mechanism at all, so Preflight can observe calls made to its own MCP tools but never the platform's built-in file/shell tools (`mcp-tools-only`). The generic-mcp fallback is `self-reported` — observable in principle, but only when the calling MCP client actually reports them. Never invent a tool-name map or setup instructions — every entry must trace to the platform's own documentation or source, cited in a comment. See [ADAPTERS.md](./docs/ADAPTERS.md) for the full per-platform reference (mechanism, detection env vars, tool-map sourcing, known gaps, setup steps).

## MCP Tool Registration

Tools are registered in `src/tools/session-stats.ts` via `registerTools()`, which receives all tracker instances and calls `server.tool()` for each MCP tool. Each tool handler:

1. Reads current state from the relevant tracker(s) via `getMetrics()`
2. Formats the result as a text content block
3. Returns `{ content: [{ type: 'text', text: JSON.stringify(result) }] }`

Tools are conditionally registered based on available dependencies (e.g., cross-session tools only register when `SessionStore` + `WeeklySummaryGenerator` are available).

### MCP Tools

See [COMMANDS_TABLE.md](./docs/COMMANDS_TABLE.md) for the complete tool catalog (session, cost/budget, workflow/anti-pattern, analytics, cross-session, and digest tools). A PR that adds, removes or renames a tool, or changes its parameters or return shape, updates that table in the same PR.

## Configuration

Config loading priority: **CLI > environment variables > config file > defaults**.

The config file path defaults to `~/.newrelic-preflight/config.json` or can be passed via `--config`.

Key config interfaces:

- `McpServerConfig` in `src/config.ts`
- `AgentConfig` in `src/core/config.ts`

### Additional Configuration Fields

Beyond the fields above: per-developer/team/org identifiers, budget caps, digest delivery, session retention, the 8 `otlp.*` OTLP export/receiver fields, `companionMode` (suppresses `ai.cost.*` gauges and tags cost-bearing Claude Code events when the same org also runs Claude Code's built-in OTel export), and `tiers` (multi-tier telemetry routing — fan events out to several NR accounts and/or local JSONL directories, selected per `eventType`; requires `mode: 'cloud'` or `'both'`). See [ADVANCED.md](./docs/ADVANCED.md) for the full field reference, including the legacy flat-key backward-compatibility behavior and the `configVersion` convention. A PR that adds or changes a config field or its environment variable documents it there in the same PR.

### Event Types

| Event Type        | Emitted By           | Use Case                                    |
| ----------------- | -------------------- | ------------------------------------------- |
| `AiBudgetWarning` | `BudgetTracker`      | Budget threshold crossed (50%, 80%, 100%)   |
| `AiTurnCost`      | `TurnCostAttributor` | Cost and tokens per tool call and per skill |

### Team Attribution Fields

All MCP server events (`AiToolCall`, `AiCodingTask`, `AiAntiPattern`, `AiMcpToolCall`, `AiProxyRequest`, `AiAuditEvent`) include team attribution fields:

- `team_id` — team identifier (from config)
- `project_id` — project identifier (auto-derived or configured)
- `org_id` — organization identifier (from config)

## Storage

All local persistence lives under `~/.newrelic-preflight/` by default:

| Path                | Format     | Purpose                                                        |
| ------------------- | ---------- | -------------------------------------------------------------- |
| `buffer.jsonl`      | JSONL      | Hook event buffer (written by collector, drained by processor) |
| `sessions/`         | JSON files | Session summaries (`YYYY-MM-DD_sessionId.json`)                |
| `weekly_summaries/` | JSON files | Cross-session weekly aggregations                              |

Every write to a `buffer-*.jsonl` file from `src/` goes through `appendToHookBuffer` in [`src/storage/hook-buffer.ts`](./src/storage/hook-buffer.ts): the collector, the Copilot SDK extension, `LocalStore`, the legacy buffer migration, and the transcript and Copilot watchers. Never append to a buffer any other way from `src/`. A raw append that races a drain is lost, and ESLint rejects `appendFileSync` in the collector, the Copilot SDK extension source and the watcher files. `npx tsx scripts/stress-hook-drain.ts` races one writer against four drainer processes and fails on any lost or doubled line. The Copilot SDK host loads the extension as one plain JavaScript file, so `npm run build:copilot-extension` bundles `src/hooks/copilot-sdk-extension.ts` into `copilot-sdk-extension/extension.mjs`. Edit the source, never the bundle. `npm run verify:copilot-extension` fails when the committed bundle is stale. `LocalStore` drains by renaming the buffer into a claim under `drains/`, then `takeClaimText` appends a seal, returns the lines before it, and deletes the claim. A writer whose line landed after a seal writes it again to the live buffer. `LocalStore` also handles session and weekly-summary persistence.

## Harvest and Ingestion

`HarvestScheduler` (in `src/core/harvest/`) manages periodic flush of events and metrics to New Relic:

- Events flush every 5 seconds (configurable)
- Metrics flush every 60 seconds (configurable)
- Failed batches are re-queued with bounded retry buffers
- `stop()` is idempotent — concurrent callers await the same flush promise

`NrIngestManager` (in `src/transport/`) wraps `HarvestScheduler` and adds log ingestion.

### Multi-Tier Telemetry Routing

`NrIngestManager` holds one `HarvestScheduler` per NR-type tier (`schedulers: Map<tierName, HarvestScheduler>`) and one `TierLocalWriter` per local-type tier (`localWriters: Map<tierName, TierLocalWriter>`). Every `ingestX()` method emits through the private `routeEvent(event)`, which asks the stateless `TierRouter` (`src/transport/tier-router.ts`) which tiers want that `eventType` and forwards to each. `HarvestScheduler` itself is unmodified — it is simply instantiated more than once, so each tier keeps its own independent retry buffer and backoff and one unreachable NR account never affects another tier.

The **primary tier** is the first NR-type tier in array order. It always carries the aggregated Metric API stream, and alone carries the NR Logs API audit entries, the OTLP bridge/transport, and the `getEventSendHealth()` counters. Another NR-type tier gets the Metric API stream when it sets `metrics: true` (`NrIngestManager.recordMetric()` records each gauge on every such scheduler). Per-tier logs and OTLP are explicit non-goals: the logs and OTLP stay on the primary tier. The one per-tier control is `logs: false` on the primary tier, which stops the NR Logs API audit entries (`NrIngestManager` skips `logIngest.addAuditRecord`) and lets `mergeTier` make that tier primary without `--tier-position first`.

`src/transport/tier-types.ts` owns `KNOWN_EVENT_TYPES` (all 17 emitted `eventType` values) and `EVENT_TYPE_SENSITIVITY`, which classifies each as `safe-shared` (aggregate counts/durations/costs) or `personal-only` (raw or lightly-redacted per-call detail: bash commands, file paths, agent descriptions, audit specifics). **Adding a new event type to `nr-ingest.ts` requires adding it to both** — `EVENT_TYPE_SENSITIVITY`'s `Record<KnownEventType, …>` type turns a forgotten entry into a compile error. `validateTiers()` warns (never blocks) when a `personal-only` type is routed to any tier other than `default`.

When the config file has no `tiers` array, `loadMcpConfig()` synthesizes one implicit tier (`name: 'default'`, `eventTypes: ['*']`) from the flat `licenseKey`/`accountId`, in memory only — existing single-account deployments behave exactly as before. An explicit `tiers` array while `mode === 'local'` is a config-load error. `mergeTier()` (`src/transport/tier-merge.ts`) is the one pure function that adds a tier to a raw config object; `preflight install --tier-file` calls it.

## Security

See [SECURITY.md](./SECURITY.md) for the full guidelines, invariants, and code review checklist. Key points:

- **Redaction** — `redactSecrets()` in `src/redaction-patterns.ts` runs the token patterns in `REDACTION_PATTERNS` (API keys, Bearer tokens, AWS/Google/GitHub/GitLab/npm/Slack/Stripe/PyPI/Hugging Face secrets, credentials in URLs, JWTs, PEM blocks, `aws_secret_access_key`) and argument rules that redact a secret argument with its value, read as one shell word (`NAME=value`, `--token`-style flags, a mysql `-p` password, curl `-u`/`-U`/`-t` credentials, `docker login -p`, `sshpass -p` and `redis-cli -a` passwords, API-key and Basic auth headers). Apply `redact()` / `redactSensitive()` before any free-form string reaches a log or NR event field, and `redactIdentifier()` to identifiers (`project_id`, `repo_url`, repo names). Names and ids (tool, skill, agent and workflow names) use `redactTokens()`, because the argument rules clip `secret:scan`; local stores redact where they write, as `redactStoredSummary()` does for every session file. See SECURITY.md § Secret Redaction.
- **Input validation** — `accountId` is validated as `/^\d{1,12}$/` at config load. `envInt` callers supply `{ min, max }` bounds. Tool names are truncated to 256 chars with control chars stripped.
- **SSRF protection** — `HttpUpstream` requires `https:` unless the host is loopback (`localhost`, `127.0.0.1`, `::1`), or a private host with `allowPrivateHosts` and `allowInsecureHttp`; it also rejects RFC-1918/loopback hosts before connecting unless `allowPrivateHosts`.
- **Process safety** — `StdioUpstream` requires an absolute command path and strips `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`, and related keys from the child env.
- **Storage permissions** — Directories created with `0o700`, files with `0o600`.
- **High security mode** — `highSecurity=true` forces `recordContent=false`; this must never be bypassed.
- **Audit trail** — `AuditTrailManager` classifies every tool call (sensitive file access, destructive commands, external network requests) and persists records to disk in real time.

## Linting

The codebase targets **0 ESLint errors and 0 warnings**. Do not introduce new lint issues when writing or modifying code:

- Never add `eslint-disable` comments to suppress warnings — fix the underlying issue instead
- Never use `as any` — use `as unknown as T` for forced type coercions, or define a typed mock interface
- Never use `: any` as a type annotation — use a concrete type, `unknown`, or a generic
- For jest mock args, use `unknown[]` instead of `any[]` (e.g. `jest.fn<Promise<T>, unknown[]>()`)
- For unused required parameters, prefix with `_` (e.g. `_config`) — configured in `eslint.config.mjs`

Run `npm run lint` before committing to verify the lint target is still met.

## Testing Conventions

- Co-located test files: `foo.ts` → `foo.test.ts` (same directory)
- Vitest claims `src/web/**/*.test.{ts,tsx}` (`npm run test:web`); Jest claims
  `*.test.ts` elsewhere under `src/` and `test/` (`npm test`). Inside `src/web` either
  extension runs, so use `.tsx` when the file contains JSX. A `.test.tsx` outside
  `src/web` is claimed by neither runner, so put JSX tests under `src/web`
- Jest with `ts-jest/presets/default-esm` preset, `node` environment
- `maxWorkers: 1` to avoid stdio deadlocks
- Tests mock `process.stderr.write` to suppress logger output
- Factory helpers (`makeRecord`, `makeSummary`, etc.) use optional `Partial<T>` overrides
- Fake timers (`jest.useFakeTimers()`) for harvest scheduler and poll interval tests
- Temp directories via `os.tmpdir()` + cleanup in `afterEach` for storage tests
- See [TEST_PATTERNS.md](./docs/TEST_PATTERNS.md) for full conventions

## Versioning and CHANGELOG

**Never bump the version or edit `CHANGELOG.md` in a PR.** The version is written in `package.json`, `package-lock.json`, `server.json`, `plugin/.claude-plugin/plugin.json`, `plugin/.mcp.json` and `kiro-power/mcp.json` (the `npx` pins), and `kiro-power/plugin.json`, and only the release PR (`npm run version-packages`) changes them. Instead, add a changeset holding the change's CHANGELOG entry:

```md
---
'@newrelic/preflight': patch
---

The CHANGELOG entry, written for someone who uses Preflight: what changed for them and why.
```

Save it as `.changeset/<short-descriptive-name>.md`, or run `npx changeset --patch @newrelic/preflight -m "..."`. Use `patch` for fixes, `minor` for new things a user can use (config fields, CLI flags, MCP tools, event attributes), and `major` for breaking changes. A PR that touches only docs, tests, CI, or scripts needs no changeset. One that changes a shipped file without anything a user would notice gets an empty one (`npx changeset --empty`), but bumping a library the dashboard bundles (React, TanStack Query, and the rest of what Vite builds into `dist/web`) changes what users get, so it gets a `patch`. CI's `changeset` job checks that a PR changing a shipped file has a changeset, leaves the version and released CHANGELOG entries alone, and doesn't delete, empty, or lower another pending changeset's bump (edit its text in place instead); it can't check the bump level, so picking it is up to you and the reviewer. See [Changesets](./CONTRIBUTING.md#changesets) for which files count as shipped and how to write the entry.

## Git Commit Conventions

- Format: `Type: Short description` (e.g., `Fix #13: Re-queue events on send failure`)
- Types: `Fix`, `Feat`, `Refactor`, `Chore`, `Test`, `Docs`
- Include `Co-Authored-By: Claude Sonnet 4.6 <noreply@anthropic.com>` when AI-assisted
- One logical change per commit

## Pull Requests

- Title: short, under 72 characters
- Body: Summary (bullet points), Test plan (checklist)
- Always run the checks in CONTRIBUTING.md's "Before opening a PR" first
- Open it as a draft; see [AI-authored pull requests](./CONTRIBUTING.md#ai-authored-pull-requests)
