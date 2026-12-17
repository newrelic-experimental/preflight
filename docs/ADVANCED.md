---
title: Advanced Configuration
description: Power-user features — OTLP export, proxy mode, local alerts, per-developer alerts, session backfill, and Terraform deployment.
---

# NR AI Coding Observability: Preflight — Advanced Configuration

Power-user features: OTLP export, proxy mode, local alerts, per-developer alerts, session backfill, and Terraform deployment.

---

## OTLP Transport

By default, Preflight sends telemetry to New Relic's proprietary Events API and Metrics API. You can optionally export to **any OpenTelemetry-compatible backend** — Datadog, Grafana Cloud, Honeycomb, a self-hosted OpenTelemetry Collector, or New Relic's OTLP endpoint — without losing the NR path.

Add these settings to `~/.newrelic-preflight/config.json`:

```json
{
  "otlpEndpoint": "https://otlp.nr-data.net",
  "otlpHeaders": { "api-key": "YOUR_LICENSE_KEY" },
  "transport": "both"
}
```

Or via environment variables:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp.nr-data.net
export OTEL_EXPORTER_OTLP_HEADERS="api-key=your-license-key"   # comma-separated key=value pairs
export NEW_RELIC_AI_TRANSPORT=both
```

| Setting        | What it does                          | Options                                                                                                                                             |
| -------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `otlpEndpoint` | OTLP/HTTP endpoint URL                | **New Relic US:** `https://otlp.nr-data.net` · **NR EU:** `https://otlp.eu01.nr-data.net` · Or any backend's OTLP URL (Datadog, Grafana, Honeycomb) |
| `otlpHeaders`  | Extra HTTP headers for authentication | **New Relic:** `{ "api-key": "YOUR_LICENSE_KEY" }` · **Datadog:** `{ "dd-api-key": "YOUR_DATADOG_API_KEY" }`                                        |
| `transport`    | How to send telemetry                 | `"nr-events-api"` (default, NR only) · `"otlp"` (OTLP only) · `"both"` (simultaneous export to NR and OTLP)                                         |

| Transport mode  | Events                           | Metrics                          |
| --------------- | -------------------------------- | -------------------------------- |
| `nr-events-api` | NR Events API                    | NR Metric API                    |
| `otlp`          | OTLP/HTTP (as log records)       | OTLP/HTTP (as gauge data points) |
| `both`          | Both simultaneously (concurrent) | Both simultaneously (concurrent) |

---

## Inbound OTLP Receiver (Proxy Mode)

When running in proxy mode, you can also enable an **inbound OTLP receiver** that acts as a local OpenTelemetry Collector. Any OTel-instrumented app pointing at `http://localhost:4318` will have its telemetry enriched with the current coding session context (`ai.session.id`, `ai.developer`, `ai.project_id`, and `ai.team_id` when `teamId` is configured) and forwarded to NR, linking application traces to the AI session that produced them. Both JSON and protobuf OTLP/HTTP payloads are enriched. Protobuf payloads are decoded and re-encoded through a bundled schema descriptor (`src/proxy/otlp-descriptor.ts`), which carries one caveat: a sender running a newer OTLP schema than the descriptor's vintage (opentelemetry-proto @ dfd0b0e) loses any fields the descriptor does not know about during re-encoding. The JSON path has no such limit. The descriptor file's header documents the exact regeneration command.

Add to `~/.newrelic-preflight/config.json`:

```json
{
  "otlpReceiverEnabled": true,
  "otlpReceiverPort": 4318,
  "otlpForwardEndpoint": "https://otlp.nr-data.net",
  "otlpForwardHeaders": { "api-key": "YOUR_LICENSE_KEY" }
}
```

Or via environment variables:

```bash
export NR_AI_OTLP_RECEIVER_ENABLED=true
export NR_AI_OTLP_RECEIVER_PORT=4318
export NR_AI_OTLP_FORWARD_ENDPOINT=https://otlp.nr-data.net
export NR_AI_OTLP_FORWARD_HEADERS="api-key=your-license-key"
```

| Setting                   | What it does                                                                                                                                                                                                                                                                                                                              | Default                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `otlpReceiverEnabled`     | Enable the local OTLP/HTTP receiver                                                                                                                                                                                                                                                                                                       | `false`                                               |
| `otlpReceiverPort`        | Port the receiver listens on                                                                                                                                                                                                                                                                                                              | `4318`                                                |
| `otlpReceiverBindAddress` | Bind address for the receiver. **Changing this from the loopback default widens the attack surface for the receiver's auth-timing and rate-limiter behavior to any host that can reach the new address, not just local processes** — leave it at `127.0.0.1` unless you specifically need non-local access and understand that trade-off. | `127.0.0.1`                                           |
| `otlpForwardEndpoint`     | Where enriched payloads are forwarded. Set to `null` to receive and enrich only.                                                                                                                                                                                                                                                          | `https://otlp.nr-data.net` (when `licenseKey` is set) |
| `otlpForwardHeaders`      | HTTP headers added to every forwarded request                                                                                                                                                                                                                                                                                             | `{ "api-key": <licenseKey> }`                         |

Point your application's OTel SDK at `http://localhost:4318`. JSON and protobuf OTLP payloads are both enriched. A payload that fails to decode is forwarded unmodified rather than dropped, and protobuf senders on a newer OTLP schema are subject to the descriptor-vintage caveat above.

---

## Proxy HTTP Upstreams (`https://` Required)

Each `proxyUpstreams` entry with `transportType: "http"` must use `https://`. Cleartext `http://` is accepted only when the host is loopback (`localhost`, `127.0.0.1`, `::1`) and `allowPrivateHosts` is set, or when the host is a private-range IP address with both `allowPrivateHosts: true` and `allowInsecureHttp: true`. A hostname is not resolved for this check, so a LAN host given by name (for example `http://nas.lan`) needs `https://` or its IP address. Any other `http://` upstream is skipped at startup with an error naming it and listed under `skippedUpstreams` in the proxy's `/health` response, which then reports `status: "degraded"`; the other upstreams still start. The same applies to an `http` entry with an unparseable URL or a blocked host. If every registered upstream is rejected, the proxy refuses to start. An entry missing a required field, such as `url`, is dropped with a warning when the config loads and is not counted here.

| Field               | Effect                                                                                                                                                                  | Default |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `allowPrivateHosts` | Skips the RFC-1918/loopback host check for this upstream. Development and testing only.                                                                                 | `false` |
| `allowInsecureHttp` | With `allowPrivateHosts`, permits `http://` to a private-range IP address. Has no effect on public hosts, and is not needed for loopback. Development and testing only. | `false` |

Migration: an upstream configured as `http://` with a non-loopback host (for example `http://mcp.internal.example.com`) is skipped until it moves to `https://`. If it is a private-range IP address on a trusted LAN you are testing, you can instead set `allowPrivateHosts: true` and `allowInsecureHttp: true` on that upstream; a hostname needs `https://` or its IP address.

---

## OTLP Config Field Names and Legacy Compatibility

The fields above (`otlpEndpoint`, `otlpHeaders`, `transport`, `otlpReceiverEnabled`, `otlpReceiverPort`, `otlpReceiverBindAddress`, `otlpForwardEndpoint`, `otlpForwardHeaders`) are the legacy flat top-level keys. On the resolved `McpServerConfig` (in code), all 8 live nested under an `otlp: {...}` object instead — matching the `dashboard`/`alerts` nesting precedent (e.g. `otlp.endpoint`, `otlp.receiverEnabled`).

The config-file schema (`ConfigFileSchema`) still accepts the flat legacy keys shown above for backward compatibility — using one logs a deprecation warning naming the specific legacy keys consulted (`pickOtlpValue()` in `loadMcpConfig()`). Env var names are unchanged either way.

`configVersion` (optional, defaults to `1`) is a config-file-only field with no env var or CLI flag — it exists purely as a documented convention (`CURRENT_CONFIG_VERSION` in `src/config.ts`) to bump when a future change to `config.json`'s shape is non-additive (a field renamed, moved, or removed), so a migration path has something to branch on. Every change to date, including the `otlp` nesting above, has been additive.

---

## Cost / Pricing Corrections

Every dollar figure Preflight reports — session cost, budget-threshold alerts, cost-per-outcome, everything downstream of `CostTracker` — is computed the same way regardless of how your organization is actually billed: `tokens × Preflight's own built-in public list-price table`. Two config options narrow that gap, and one config option (already existing, undocumented until now) lets you close it exactly:

**`customPricingFile`** (env: `NEW_RELIC_AI_CUSTOM_PRICING_FILE`): path to a JSON file of `{ "model-id": { "inputPerMTok": ..., "outputPerMTok": ..., ... } }` entries (see `ModelPricing` in `src/core/pricing.ts`) that fully replaces the built-in table for the models it lists. If your organization has contracted per-model rates, enter them here model-by-model and Preflight reports at your real rate, no multiplier needed. Without this file, Preflight prices from the built-in table in `src/core/pricing-data.ts` alone.

**Model name matching.** Preflight strips Bedrock system inference-profile ARNs (`arn:aws:bedrock:<region>:<account>:inference-profile/us.anthropic.claude-sonnet-4-6`, `arn:aws:bedrock:<region>::foundation-model/...`) and a leading `<provider>/` segment (`bedrock/claude-sonnet-4-6`) down to the embedded model id before looking up a price. Application inference profile ARNs and names your gateway invents (`gw-claude-sonnet`) say nothing about the model behind them, so they price at $0 until you map them. Add an `aliases` object to the custom pricing file:

```json
{
  "aliases": {
    "gw-claude-sonnet": "claude-sonnet-4-6",
    "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123xyz": "claude-sonnet-4-6"
  }
}
```

An alias reuses the target model's rates, so there is no rate table to keep current. The target must be a model Preflight can price, either built in or defined by a rate entry in the same file. An alias to an unknown model is logged once at startup and ignored. A file may hold only `aliases`, only rate entries, or both. A file with only `aliases` keeps the built-in table, so an alias can target any model the built-in table prices. Models that still cannot be priced are listed in `unpriced_models` in the `nr_observe_get_cost_breakdown` response.

**`pricingRefresh`** (env: `NEW_RELIC_AI_PRICING_REFRESH`, default `true`): fetches LiteLLM's community price file in the background at server start, caches it at `<storagePath>/pricing-cache.json`, and refetches once the cache is a day old, at a later start or at the hourly recheck a long-running server makes. It prices models the built-in table and `customPricingFile` do not resolve, by exact model ID only, and takes precedence over family estimates. Set it to `false` to make no request and read or write no cache file. `highSecurity=true` forces it off.

**`experimentalArtifacts`** (env: `NEW_RELIC_AI_EXPERIMENTAL_ARTIFACTS`, default `false`): experimental. Adds an Artifacts page to the local dashboard that lists the `.html` and `.htm` files your coding agent wrote or edited, grouped by repo or by directory. Opening one shows it in a new tab in a sandboxed origin with no access to Preflight's own API. The same list is at `GET /api/artifacts`, and `GET /api/artifacts/view?path=` serves a listed file. The list comes from the newest 20,000 audit trail rows, so it needs no extra capture. A file whose path the audit trail redacts, such as one with `sk-` followed by about 20 more characters (`disk-usage-analysis-report.html`), is not listed. `highSecurity=true` forces it off.

**`costRateMultiplier`** (env: `NEW_RELIC_AI_COST_RATE_MULTIPLIER`): a flat discount factor, `0 < x ≤ 1`, applied to every dollar figure `CostTracker` computes — a cheaper alternative to `customPricingFile` when you have a single blended discount off list price rather than distinct per-model contracted rates. Mirrors the semantics of Claude Code's own `modelPricing.multiplier` managed setting.

```json
{
  "costRateMultiplier": 0.85
}
```

**`dataResidencyPremium`** (env: `NEW_RELIC_AI_DATA_RESIDENCY_PREMIUM`, boolean): applies the same 1.1× US-only-inference premium Claude Code itself applies for data-residency workspaces ([pricing docs](https://platform.claude.com/docs/en/about-claude/pricing#data-residency-pricing)). Combines multiplicatively with `costRateMultiplier` when both are set.

Both are resolved once at startup into a single combined factor passed to `CostTracker`'s constructor, and every downstream consumer — `ModelUsageTracker`, `BudgetTracker`'s threshold alerts, day/task/workflow-run cost buckets — inherits the correction automatically, since they all read from the same `CostBreakdown` this factor scales. `nr_observe_get_cost_breakdown` reports the factor actually in effect as `rate_multiplier_applied` (see [COMMANDS_TABLE.md](./COMMANDS_TABLE.md)) so a consumer can tell whether a figure is still raw list price.

**What this doesn't do:** Preflight does not read Claude Code's own `modelPricing` managed setting automatically. That setting is Managed-only scope, delivered through one of four mechanisms (server-managed settings from the claude.ai console, MDM/OS policy, a `managed-settings.json` file, or a policy helper program) — only one of which is a static file at a documented path, and by default only the single highest-priority source that's actually present is the one in effect. Reading the file unconditionally would risk silently applying a stale or overridden rate whenever a different mechanism is the one Claude Code actually selected. If you know your organization's contracted rate, enter it directly via `costRateMultiplier` or `customPricingFile` instead — the same numbers you'd put in Claude Code's own `modelPricing.overrides`/`multiplier` (see [Report spend at your contracted rates](https://code.claude.com/docs/en/costs#report-spend-at-your-contracted-rates)) work here too.

Similarly, Preflight cannot detect the data-residency premium per-response the way Claude Code's own `/usage` figure does (that requires seeing which specific API responses were billed at the residency rate, which no hook or event exposes) — `dataResidencyPremium` is an explicit opt-in flag for "always apply 1.1×," not automatic detection.

---

## Reported Spend

**`reportedSpend`** is a config-file-only field with no env var or CLI flag. It holds the spend your organization reports, typed in from a finance dashboard, so it can sit beside Preflight's estimate. Set it from the Reported spend section of the dashboard's Settings page, or through `PATCH /api/settings`.

```json
{
  "reportedSpend": [
    { "periodKind": "daily", "amountUsd": 412.5, "asOf": "2026-11-20T15:00:00.000Z" },
    { "periodKind": "weekly", "amountUsd": 2100, "asOf": "2026-11-20T15:00:00.000Z" }
  ]
}
```

- `periodKind` is `daily` or `weekly`. A save replaces that period's entry, so there is one of each at most.
- `amountUsd` is a number from 0 to 1,000,000,000.
- `asOf` is an ISO timestamp the server sets when the value is saved. `PATCH /api/settings` takes `reportedSpend: { periodKind, amountUsd }`, rejects a client-sent `asOf`, and clears that period when `amountUsd` is `null`.

An entry that breaks these rules fails config load, like any other invalid config field. The daily value shows on Today's daily budget tile, and both show in Settings. A daily value saved before today, or a weekly value saved before this week's Monday, in local time, is labeled stale. The reported value never feeds the estimate, `BudgetTracker` or budget alerts.

**`reportedSpendFile`** is the absolute path of a JSON file that holds reported spend in the same shape, `asOf` included, so a script or export job can keep it current. It is config-file only too: `PATCH /api/settings` rejects it, so the dashboard API can never point the server at another file.

```json
{ "reportedSpendFile": "/srv/finance/preflight-spend.json" }
```

```json
{
  "reportedSpend": [
    { "periodKind": "daily", "amountUsd": 412.5, "asOf": "2026-11-20T15:00:00.000Z" }
  ]
}
```

- The file is read on each `GET /api/settings`, so a rewrite shows the next time a dashboard page loads settings, such as on a reload or a move to another page.
- The writer sets `asOf`, the time its figure is current as of. The server keeps it as written, so billing lag shows up as stale.
- For each period, a file entry replaces the typed-in one, and Settings shows it read-only. Typed-in values for periods the file leaves out keep working.
- A leading UTF-8 byte order mark, which Windows PowerShell 5 writes, is skipped.
- A relative path, a missing, unreadable or invalid file, or a file over 64 KiB is ignored as a whole. A relative path is never resolved against the server's working directory; it reports `must be an absolute path`. An entry that breaks the rules above makes the file invalid. `GET /api/settings` still returns 200, with the reason in `reportedSpendFileError`, and Settings shows it.

---

## allowHeadlessInstall

**`allowHeadlessInstall`** (env: `NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL`, default `false`): lets the `nr_observe_install_hooks` MCP tool write Preflight's hook entries into `~/.claude/settings.json`. Any connected MCP client can call that tool, so it is off by default. With the default, the tool returns an error that tells the user to run `preflight install` or set this flag, and changes nothing on disk. `highSecurity` forces it off. Each install the tool makes is recorded as a `HookInstall` entry in the local audit trail and sent to New Relic as an `AiAuditEvent`. The event is sent at install time, including on a fresh install whose session is not yet identified. If Preflight hooks already exist in the project's `.claude/settings.json`, the tool reports them as installed and writes nothing.

To opt in, set it in the config file or the environment:

```json
{
  "allowHeadlessInstall": true
}
```

Each install that changes `settings.json` adds a `HookInstall` entry to the audit trail (`nr-observe://session/audit-log`), recording the settings path. A call that finds the hooks already installed changes nothing and adds no entry. The value is also reported by `nr_observe_get_config`.

---

## Companion Mode (Running Alongside Claude Code's Built-in OTel)

Claude Code has its own built-in OTel export for cost, tokens, lines-of-code, and session-time metrics. Preflight's `session_id` equals that export's `session.id` for Claude Code sessions, so the two streams join cleanly — which also means an org that enables both, feeding them into one blended "org AI spend" dashboard, roughly doubles the true cost and token counts. `companionMode` exists to stop that without losing either signal.

Companion mode turns on by itself when Preflight sees Claude Code's OTel metrics export going to New Relic. It checks the environment Claude Code passes to the MCP server: `CLAUDE_CODE_ENABLE_TELEMETRY` is on, `OTEL_METRICS_EXPORTER` includes `otlp`, and the OTLP endpoint (`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT`) is an `nr-data.net` host. An export to any other backend, or through a collector on another host, is not detected. Set companion mode explicitly in those cases.

Detection does not follow Claude Code through Preflight's own OTLP receiver, because the receiver runs only in proxy mode and may not be forwarding. When the config enables the receiver with a New Relic forward endpoint and your shell's Claude Code OTel export points at it, `preflight doctor` warns; set `companionMode: true` (or `NR_AI_COMPANION_MODE=true`) when that proxy actually forwards Claude Code's metrics, or New Relic counts the cost twice. The warning and the `Companion mode` check read the shell environment of the process that runs `doctor`, overlaid with the `env` blocks of Claude Code's user (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`) and managed (`managed-settings.json`, then the `managed-settings.d/*.json` drop-ins in alphabetical order) settings, with the later files winning. Claude Code ignores telemetry variables in a project's `.claude/settings.json` and `.claude/settings.local.json`, so `doctor` skips those too, except for an `OTEL_*_EXPORTER` of `none`, which still turns export off. Server-managed settings, MDM, and registry policy are not read.

An explicit setting always wins over detection. In `~/.newrelic-preflight/config.json`:

```json
{
  "companionMode": true
}
```

Or in the environment:

```bash
export NR_AI_COMPANION_MODE=false
```

`preflight doctor` shows the resolved value and where it came from, using the environment of the shell it runs in. If Claude Code's OTel settings come from its own settings `env` rather than your shell, doctor can report `false (source: default)` while the MCP server detected the export and resolved `true`.

| Setting         | What it does                                                       | Default                                                               |
| --------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `companionMode` | Suppresses `ai.cost.*` gauges and tags cost-bearing events (below) | `true` when Claude Code's OTel export goes to New Relic, else `false` |

With `companionMode: true`:

- **Suppressed** — the whole `ai.cost.*` gauge family (`session_total_usd`, `tokens_input`/`tokens_output`/`tokens_thinking`/`tokens_cache_read`/`tokens_cache_creation`, `cache_savings_usd`, `cost_per_line_of_code`, `cost_per_file_modified`, `report_count`, `estimation_count`, `subagent_usd`, `parent_usd`) is not emitted from `emitSessionGauges()`. Gauges carry no per-datapoint platform attribute, so suppression is the only way to stop the blended-dashboard double-count — there's no field to tag instead.
- **Tagged, not dropped** — cost-bearing events keep every field they'd normally carry and gain `cost_authority: 'external'`: `AiCodingTask` (when the task's `platform` is `claude-code` — a task from another platform has no OTel twin, so it's left untagged), `AiTurnCost` (when the turn's `platform` is `claude-code` for the same reason), `AiWorkUnit` (when the run's platform is `claude-code`, taken from the call that opened it or, for a `/<skill>` run, its first priced turn, so it is tagged the way its `AiTurnCost` rows are), `AiSubagentTurn`, and `AiWorkflowRun` (both are always derived from a Claude Code transcript, so they're tagged unconditionally whenever companion mode is on).
- **Unchanged** — everything else: task detection, efficiency scoring, anti-pattern detection, the audit trail, context tracking, MCP proxy metrics, and git outcome counts keep flowing normally and are never double-counted. Claude Code's OTel export carries repository and commit identity rather than counts; see [Repository identity across both streams](#repository-identity-across-both-streams). The local dashboard and budget tracking are unaffected too — both read `CostTracker`'s own totals directly, never the exported gauges.

For a blended deployment, treat each signal's canonical source this way:

| Signal                                                                                       | Canonical source                                                                                        |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Cost / tokens                                                                                | Claude Code's OTel export                                                                               |
| Tasks, efficiency, anti-patterns, audit, context, MCP proxy, git outcome counts (`ai.git.*`) | Preflight                                                                                               |
| Commit identity (SHA, branch)                                                                | Claude Code's OTel export, `vcs.ref.head.*` on `git commit` tool results with `OTEL_LOG_TOOL_DETAILS=1` |

Because cost-bearing fields are tagged rather than removed, reconciliation is still possible — a query that needs Preflight's cost breakdown for some other purpose can filter to `cost_authority = 'external'` and cross-reference against the OTel-sourced total, joined on `session_id` / `session.id`.

### Repository identity across both streams

Claude Code v2.1.269 and later tags its metrics and events with `vcs.repository.url.full`, `vcs.owner.name`, `vcs.repository.name`, and `vcs.provider.name` when `OTEL_METRICS_INCLUDE_REPOSITORY=true` (default `false`). It derives them once per session from the `origin` remote, lowercases the values, and strips credentials.

Preflight's `project_id` carries the same fact in a different shape. When no `projectId` is configured, `projectIdFromRemote()` in `src/lib/git-remote.ts` takes the last two path segments of `git remote get-url origin` with case preserved, or the lone segment of a one-segment path such as a Gerrit or gitolite remote, and never the host. So a checkout of `https://github.com/NewRelic-Experimental/preflight` reports `project_id = 'NewRelic-Experimental/preflight'` to Preflight and `vcs.owner.name = 'newrelic-experimental'` plus `vcs.repository.name = 'preflight'` to Claude Code's export. The two fields do not string-match, and NRQL has no case-folding function to bridge them. Join on the session id instead and facet Preflight's events by the repository Claude Code reported:

```sql
FROM AiCodingTask
  JOIN (FROM Log SELECT latest(`vcs.repository.url.full`) AS repo WHERE `vcs.repository.url.full` IS NOT NULL FACET `session.id` LIMIT MAX)
  ON session_id = `session.id`
SELECT count(*) FACET repo
```

The join also sidesteps GitLab subgroups, where `vcs.owner.name` holds the full group path while `project_id` keeps only the last two segments, so a repo at `group/subgroup/repo` is `group/subgroup` plus `repo` on the Claude Code side and `subgroup/repo` on the Preflight side.

If Claude Code's OTLP export points at Preflight's inbound receiver, the `vcs.*` keys reach New Relic untouched alongside the `ai.session.id`, `ai.developer`, `ai.project_id`, and `ai.team_id` enrichment keys. The receiver appends only the keys it does not find and never renames, drops, or overwrites an attribute the sender set. It speaks HTTP/1.1 only, so gRPC never reaches it. Set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` or `http/protobuf` on the Claude Code side.

Commit identity lives only in Claude Code's stream. With `OTEL_LOG_TOOL_DETAILS=1`, a successful `git commit` run through the Bash or PowerShell tool adds `vcs.ref.head.revision` (the SHA), `vcs.ref.head.name` (the branch), and `vcs.ref.head.type` to that `claude_code.tool_result` event. Preflight's `ai.git.commit_count`, `ai.git.push_count`, `ai.git.force_push_count`, `ai.git.pr_created`, and `ai.git.pr_merged` gauges count commits, pushes, force-pushes, and PRs but never carry a SHA or branch. The two do not overlap, and companion mode changes neither.

One consequence to plan for: two of the shipped alert conditions query the suppressed gauge family — `alerts/conditions/05-session-cost-budget.json` and `alerts/conditions-personal/02-personal-session-cost.json` both alert on `ai.cost.session_total_usd`. With companion mode on, those conditions receive no data and go quiet. Rebuild the equivalent alerts on Claude Code's OTel cost metrics (the canonical cost source in this deployment), or don't deploy those two conditions.

---

## Multi-Tier Telemetry Routing

Route each event type to a different destination — your own New Relic account, a shared team account, and/or a directory on disk — from a single Preflight process.

Requires `mode: "cloud"` or `mode: "both"`. Tiers fan out the cloud export path; an explicit `tiers` array while `mode` is `"local"` is a config-load error.

```jsonc
{
  "mode": "cloud",
  "licenseKey": "...",
  "accountId": "12345",
  "tiers": [
    {
      "name": "personal",
      "destination": { "type": "nr", "licenseKey": "...", "accountId": "12345" },
      "eventTypes": ["*"],
    },
    {
      "name": "team",
      "destination": { "type": "nr", "licenseKey": "...", "accountId": "67890" },
      "eventTypes": ["AiCodingTask", "AiSubagentTurn"],
    },
    {
      "name": "org",
      "destination": { "type": "local", "path": "/shared/nas/preflight-org" },
      "eventTypes": ["AiCodingTask"],
    },
  ],
}
```

### Tier fields

| Field                           | Required     | Notes                                                                                                                                                                                                                                           |
| ------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                          | yes          | Unique, non-empty. `"default"` is the reserved name of the implicit tier and is the only name exempt from the personal-only warning.                                                                                                            |
| `destination.type`              | yes          | `"nr"` or `"local"`.                                                                                                                                                                                                                            |
| `destination.licenseKey`        | `nr` only    | This tier's own NR ingest license key.                                                                                                                                                                                                          |
| `destination.licenseKeyCommand` | `nr` only    | Argv array run to read this tier's key instead of `licenseKey`. See [Secret Helper Commands](#secret-helper-commands).                                                                                                                          |
| `destination.accountId`         | no           | Optional. 1–12 decimal digits, as a JSON string. Shown in diagnostics only; the license key selects the account events go to.                                                                                                                   |
| `destination.collectorHost`     | `nr` only    | Optional. Region keyword (`us`, `eu`, `jp`, `gov`, `staging`) or a host for this tier only. Unset, the tier uses the top-level `collectorHost` (an `eu01` top-level key counts as `eu`), then its own key's prefix. Rejected on a `local` tier. |
| `destination.path`              | `local` only | Directory for JSONL output. Relative paths are resolved to absolute at config load.                                                                                                                                                             |
| `eventTypes`                    | yes          | Non-empty. Either `["*"]` (everything) or an explicit list of known event types.                                                                                                                                                                |
| `metrics`                       | no           | `nr` only. `true` sends this tier the aggregated gauges too. See [Gauges on more than one tier](#gauges-on-more-than-one-tier).                                                                                                                 |
| `logs`                          | no           | `nr` only, default `true`. `false` keeps the audit log entries (tool, file path, command) out of the NR Logs API when this tier is primary. See [Primary tier](#primary-tier). Rejected on a `local` tier.                                      |

There is no environment variable for `tiers`. Edit the config file, add one tier with `preflight install --tier-file`, or answer the tier questions in `preflight setup`.

### Adding a tier with `preflight install`

`preflight install --tier-file tier.json` merges the tier in `tier.json` (the same fields as above; `collectorHost` may also sit beside `destination`, and the merge moves it inside) into `config.json`, without hand-editing it. It works with `--target-user`, so a fleet script can run it as root for each user. The merge:

- **Keeps the existing account.** A flat `licenseKey`/`licenseKeyCommand` and `accountId` are written out as a `default` tier with `eventTypes: ["*"]` and `metrics: true`. Once a `tiers` array exists the flat key no longer ships, so without this the user's own telemetry would stop.
- **Places the tier.** The new tier is appended by default, so the user's own account stays the primary tier. The primary tier alone carries the audit log entries (tool, file path, command), OTLP and send-health, whatever its `eventTypes` say. `--tier-position first` puts the new tier first, which makes it primary if it is an `nr` tier; use it for an IT account that should receive everything.
- **Refuses to make a tier primary unasked.** When the config has no `nr` account of its own (no config, `{"mode":"local"}`, or no key), an `nr` tier added last would still be the first `nr` tier, so the primary. Install then stops before writing any file and says why. Pass `--license-key` to add the user's own account in the same run, or `--tier-position first` to make the tier primary on purpose. A tier that sets `"logs": false` is not refused, because the audit log never reaches it. The setup wizard's "First" answer is the same choice. A `tiers` array with only `local` tiers refuses too, even beside a top-level key, because the array replaces that key at load; there only `--tier-position first` or an `nr` tier of the user's own helps, and the message says so.
- **Is idempotent by tier name.** A second run with a tier of the same name changes nothing, so a script can run on every machine.
- **Leaves an existing `tiers` array alone** and only adds the new tier.
- **Moves `mode` from `local` or unset to `both`**, because `tiers` under `local` fails config load. `cloud` and `both` are kept.
- **Gives a config with no key the tier's key** as its top-level key when the tier goes first, because cloud and both modes still require one.
- **Keeps `collectorHost` on the tier.** It applies to that tier alone, so the config's own `collectorHost` is left as it is. The one exception is a config with no key: the tier's key becomes the top-level key, and the tier's `collectorHost` is copied to the top level with it, unless the config already has one.

Use `licenseKeyCommand` in the tier file so the key is never written to `config.json`. Its first element must be an absolute path, as config load requires; install and `preflight validate` reject a relative one. `tier.json` is read and validated like the config loader would before any file is written, so a malformed tier leaves the machine unchanged. With `--target-user` the file is read as that user, so it must be readable by them, and the path must be absolute because that install runs from the user's home.

### Example configs

[`examples/tiers/`](../examples/tiers) holds a full `config.json` for a solo developer (`solo-dev.json`, local only), a small team (`small-team.json`, one shared account) and an IT-managed organization (`enterprise-it-managed.json`: the developer's own account, a team account that takes only safe-shared event types, and a local archive directory). For rolling a tier out to many machines, see [Adding an org-wide tier](./FLEET_DEPLOYMENT.md#adding-an-org-wide-tier).

### Event-type sensitivity

| Category                                                                                                                   | Event types                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `safe-shared` — aggregated counts/durations/costs, no raw paths/commands/user text                                         | `AiProxyRequest`, `AiCodingTask`, `AiSubagentTurn`, `AiRetryAlert`, `AiTurnCost`, `AiSkillRun`, `AiWorkUnit`, `AiSkillRunSummary`, `AiContextSnapshot`, `AiBudgetWarning`, `AiObservabilityHealth` |
| `personal-only` — raw or lightly-redacted per-call detail (bash commands, file paths, agent descriptions, audit specifics) | `AiToolCall`, `AiMcpToolCall`, `AiWorkflowRun`, `AiAntiPattern`, `AiAuditEvent`, `AiSkillRunNote`                                                                                                  |

Routing a `personal-only` type to a tier other than `default` logs a warning on stderr and proceeds — it is a deliberate, informed operator choice, not an error. Routing is **event-type-level only**: there is no per-tier field redaction or projection, so a tier that receives `AiToolCall` receives the whole event.

### Primary tier

The first `nr`-type tier in the array is the **primary tier**. It carries:

- the aggregated Metric API stream (all `ai.*` gauges)
- NR Logs API audit entries
- the OTLP exporter, when `otlp.transport` is `otlp` or `both`
- the `nr_observe_health` event-send health counters

Logs and OTLP stay on the primary tier. Gauges go to the primary tier and to any other `nr` tier that sets `metrics: true`. At least one `nr`-type tier is required; a `tiers` array containing only `local` destinations fails config load.

The audit log entries carry the tool name, file path and command (secrets redacted) of every call, whatever the primary tier's `eventTypes` say. To keep them out of a primary tier, set `"logs": false` on it. The tier still receives its events, the gauges, OTLP and send-health. Use it when the primary tier is an organization account, which is the case on a machine with no New Relic account of its own:

```jsonc
{
  "name": "org",
  "destination": { "type": "nr", "licenseKeyCommand": ["/usr/local/libexec/nr-key"] },
  "eventTypes": ["AiCodingTask", "AiTurnCost", "AiBudgetWarning"],
  "logs": false,
}
```

`logs: false` has no effect on a tier that is not primary, because only the primary tier ever receives the entries. It does not turn off the `AiAuditEvent` event: leave `AiAuditEvent` out of `eventTypes` to keep that event off the tier too. It does not cover OTLP export, which is off unless `otlp.transport` is `otlp` or `both`.

### Gauges on more than one tier

The dashboards, alert conditions and scorecard rules that read `FROM Metric` (efficiency score, session cost, token and cache counts, git counts) are empty in an account that never receives the gauges. Set `metrics: true` on an `nr` tier to send it the same aggregated gauges the primary tier sends, with that tier's own license key:

```jsonc
{
  "tiers": [
    {
      "name": "central",
      "destination": { "type": "nr", "licenseKeyCommand": ["/usr/local/libexec/nr-key"] },
      "eventTypes": ["*"],
    },
    {
      "name": "default",
      "destination": { "type": "nr", "licenseKey": "..." },
      "eventTypes": ["*"],
      "metrics": true,
    },
  ],
}
```

Each tier keeps its own retry buffer and backoff, so an unreachable account never delays another. Depending on the gauge, they carry the `developer`, `team_id`, `project_id`, `org_id`, `repo_url` and `session_id` attributes, so enable the flag only on accounts that should see them. Setting it on the primary tier changes nothing, and a `local` tier with `metrics: true` fails config load. The `nr.ai.*` delivery self-monitoring gauges already report to each tier's own account without the flag.

### Local-tier output

Each `local` tier appends to `<path>/events-YYYY-MM-DD.jsonl` (one file per UTC day, one JSON object per line), creating directories with mode `0o700` and files with mode `0o600` — the same permission invariant as `~/.newrelic-preflight/`. Writes are best-effort: a failure (unmounted share, permission denied) logs a warning, increments a counter, and never throws, so a broken local tier cannot affect any other tier or the MCP server.

### Failure isolation

Every `nr` tier gets its own `HarvestScheduler`, so each keeps an independent retry buffer and backoff. One unreachable NR account retries on its own schedule while every other tier continues delivering normally.

### Backward compatibility

Omit `tiers` entirely and nothing changes: the flat `licenseKey` (and `accountId`, when set) become one implicit tier (`name: "default"`, `eventTypes: ["*"]`), resolved in memory and never written back to the config file.

### Misconfiguration is fatal at startup

The following throw at config load with a specific message, following the same fail-fast convention as the `licenseKey`/`accountId`/`homelabServerUrl` checks: an empty `tiers` array, a duplicate tier name, a blank name, an unknown `destination.type`, an `nr` destination missing both `licenseKey` and `licenseKeyCommand` or with an `accountId` that is set but malformed, a `local` destination missing `path`, an empty or unknown-valued `eventTypes`, and an array with no `nr`-type tier.

A tier that lists the retired `SecurityAlert` event type alongside other event types loads, logs a warning, and drops the name, so its alerts then need `AiAuditEvent` routed to it explicitly. A tier that lists only `SecurityAlert` fails at startup with an error that names the tier, because a silent gap in security alerts is worse than a failed start. Edit it to list `AiAuditEvent`, which is `personal-only`.

### Not covered

**Confirming the routing.** At startup Preflight logs `Telemetry tiers resolved` with each tier's name, destination, event types, and the primary tier. The same list is returned by `nr_observe_get_config` and `GET /api/settings` as `tiers` and `primaryTier`, with no license keys. In `nr_observe_get_config`, a local tier also reports `writes` and `failures` since startup. Read `tiers` rather than the flat `accountId` when tiers are configured.

Homelab forwarding (`homelabServerUrl`, see [homelab.md](./homelab.md)) is a separate mechanism and is unaffected by tiers.

---

## Secret Helper Commands

`licenseKey`, `nrApiKey` and `digestWebhookUrl` can come from a command instead of sitting in plaintext in `config.json`. Set the matching `*Command` field to the command's argv. Preflight runs it once at startup and reads the secret from stdout.

```jsonc
{
  "mode": "cloud",
  "accountId": "12345",
  // macOS Keychain. Store it first with:
  //   security add-generic-password -a preflight -s preflight-license-key -w
  "licenseKeyCommand": [
    "/usr/bin/security",
    "find-generic-password",
    "-a",
    "preflight",
    "-s",
    "preflight-license-key",
    "-w",
  ],
  // 1Password CLI (run `command -v op` for the path on your machine)
  "nrApiKeyCommand": ["/opt/homebrew/bin/op", "read", "op://Private/Preflight/nr-api-key"],
  // HashiCorp Vault
  "digestWebhookUrlCommand": [
    "/usr/local/bin/vault",
    "kv",
    "get",
    "-field=webhook_url",
    "secret/preflight",
  ],
}
```

| Field                     | Supplies           | Env var that outranks it          |
| ------------------------- | ------------------ | --------------------------------- |
| `licenseKeyCommand`       | `licenseKey`       | `NEW_RELIC_LICENSE_KEY`           |
| `nrApiKeyCommand`         | `nrApiKey`         | `NEW_RELIC_API_KEY`               |
| `digestWebhookUrlCommand` | `digestWebhookUrl` | `NEW_RELIC_AI_DIGEST_WEBHOOK_URL` |

**Precedence.** Env var > `*Command` > plaintext value in the file > unset. A blank env var counts as unset. None of these fields has a CLI flag. The command does not run when the env var is set. If both `licenseKeyCommand` and `licenseKey` are in the file, the command wins and Preflight logs a warning. `licenseKeyCommand` and `nrApiKeyCommand` do not run when the resolved mode is `local`, since local mode sends nothing to your New Relic account. `digestWebhookUrlCommand` does run in local mode, because the digest goes to Slack, not New Relic.

**Where helpers run.** Only at server startup and in `preflight doctor`. The dashboard's Settings page polls `/api/diagnostics` every 60 seconds; that route reports each secret's source without running the helper, so a Keychain or `op` helper never prompts on a poll.

**How the command runs.**

- The value is a JSON array: the executable, then its arguments. A single string is rejected. There is no shell, so quoting, `$VARS`, pipes and `~` are passed to the command literally.
- The first element must be an absolute path, and `preflight validate` reports one that is not. A bare name such as `security` is rejected, so a writable directory early in `PATH` cannot substitute another program.
- On Windows the command is started without a shell, so `.cmd` and `.bat` shims such as `op.cmd` do not work. Point at the real `.exe`.
- The command inherits Preflight's environment minus the injection-capable variables listed in [SECURITY.md](../SECURITY.md#process-execution-safety) (`LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS` and the rest).
- stdin is closed and stderr is discarded. One trailing newline is removed from stdout. Everything else is kept as is.
- The command must exit with status 0 within 20 seconds and print at most 64 KiB.

**Failures stop startup.** For `licenseKeyCommand`, a command that is not an absolute path, cannot be started, exits non-zero, is killed, times out, prints too much, or prints nothing fails config load with an error that names the field and the failure, for example `Could not read licenseKey from licenseKeyCommand: the command exited with a non-zero status (1)`. The error never contains the command's output or arguments. Run the command yourself in a terminal to see why it failed. `preflight doctor` reports the same error under "Telemetry mode". The `--local` dashboard does not exit on this failure: it falls back to local mode, as it does for a missing key, and logs that the helper failed. This includes a failing tier `licenseKeyCommand`. The fallback ignores the `tiers` array, because `tiers` is not allowed in local mode.

**Optional secrets only warn.** `nrApiKeyCommand` and `digestWebhookUrlCommand` feed features that are not needed to run (team summaries, the weekly digest). When one fails, Preflight logs the same error as a warning, starts without that secret, and reports its source as `unset`. The plaintext value in the file is not used as a fallback.

**Validation is unchanged.** The resolved value goes through the same checks as a plaintext one. A license key of `"null"` is rejected at load, and the digest webhook URL must be an `https://hooks.slack.com/` URL when the digest is sent.

**Setup wizard on macOS.** `preflight setup` offers to store the license key, and the API key if you enter one, in the login Keychain. Answer `y` and the wizard stores each secret under the services `preflight-license-key` and `preflight-nr-api-key` for your user, reads it back to confirm, and writes `licenseKeyCommand` / `nrApiKeyCommand` instead of the plaintext value. The default is `n`, which keeps today's plaintext behavior. If the Keychain write fails, the wizard says so and writes the plaintext value. Re-running the wizard with a `licenseKeyCommand` or `nrApiKeyCommand` already set keeps it when you leave that key prompt blank, and typing a new key replaces the command. To remove a stored secret, re-run `preflight setup` and type the key (or delete `licenseKeyCommand` / `nrApiKeyCommand` from `config.json`), then run `security delete-generic-password -s preflight-license-key -a "$USER"`, and the same with `-s preflight-nr-api-key` for the API key.

**Seeing where a secret came from.** `nr_observe_get_config` returns a `secretSources` object, and `preflight doctor` prints a "Secret sources" line. Each field reports `env`, `command`, `file` or `unset`, never the value.

**GUI-launched clients and launchd.** An MCP client started from the Dock or Finder does not see variables set in your shell profile. A helper that needs `VAULT_ADDR`, `VAULT_TOKEN` or 1Password's `OP_*` variables either reads them from its own config file (`~/.vault-token`, the 1Password desktop app integration) or fails. The macOS Keychain needs a logged-in GUI session, so a launchd daemon or SSH session can get `User interaction is not allowed`. The first Keychain read from Preflight's `node` binary can show an access prompt. Startup waits for it until the 20-second timeout, so choose **Always Allow**.

**Weekly digest.** When `NEW_RELIC_AI_DIGEST_WEBHOOK_URL` or `digestWebhookUrlCommand` supplies the webhook URL, sending the digest uses that value. A URL written to the file by the dashboard is ignored until you remove both, and `nr_observe_subscribe_digest` refuses to save one while either is set. The dashboard's Alerts page says when an override is active, without showing the overriding value. If the command fails, the digest is not sent to the file's URL.

**Tier destinations.** An `nr` tier can set `destination.licenseKeyCommand` (an argv array) instead of `destination.licenseKey`. See [Tier fields](#tier-fields). It follows the same rules as the top-level field: no shell, stripped env, 20-second timeout, and an error that never contains the output. A failure names the tier, for example `Could not read licenseKey for tier "team" from licenseKeyCommand: the command exited with a non-zero status (1)`. Tiers have no environment variable, so the order is `licenseKeyCommand` > `licenseKey`; with both set, the command wins and Preflight logs a warning. The top-level `licenseKey` (or `licenseKeyCommand`) is still required when `mode` is not `local`. `accountId` is optional.

### Scoping `nrApiKey`

`nrApiKey` is a New Relic User API key. It carries its user's permissions across every account that user can reach, not just `accountId`. Only `nr_observe_get_team_summary` uses it. Leave it unset if you do not need team summaries. Otherwise create it for a user whose role can only query the accounts that hold Preflight data.

---

## Data Retention

`retainSessionsDays` sets how many days Preflight keeps its local session summaries, weekly summaries, and cost ledger before deleting them. Instead of a day count, you can name a preset with `retentionPolicy` in `config.json`, or with `NEW_RELIC_AI_RETENTION_POLICY`:

```json
{
  "retentionPolicy": "gdpr-minimisation"
}
```

| Preset              | Days | Rationale                                                 |
| ------------------- | ---- | --------------------------------------------------------- |
| `default`           | 90   | Balanced default for personal coaching history.           |
| `gdpr-minimisation` | 30   | Data minimisation principle under GDPR Article 5(1)(e).   |
| `soc2-audit`        | 365  | One-year audit log retention common in SOC 2 engagements. |
| `hipaa-audit`       | 2190 | HIPAA audit log requirement (6 years).                    |
| `minimal`           | 7    | For teams with strict data residency constraints.         |

Presets set only how long Preflight keeps its local session, weekly summary, and ledger files. They do not change data already sent to New Relic. They are defaults to start from, not compliance advice. Check the retention your own obligations require with your compliance or legal team.

`preflight setup --retention <policy>` writes the preset without the prompt. The setup wizard also asks for it, and Enter keeps the current value. A preset picked in either place (flag or typed) removes a `retainSessionsDays` already in `config.json`, because the explicit preset is the newer choice. The wizard prints the removed value. Enter leaves `retainSessionsDays` in place, and it still takes precedence.

To use a custom value, set `retainSessionsDays` to a positive integer in `config.json`, or export `NEW_RELIC_AI_RETAIN_SESSIONS_DAYS`. Set it to `null` to turn deletion off. Explicit day counts always win over a preset at the same level. Precedence, highest first:

1. `NEW_RELIC_AI_RETAIN_SESSIONS_DAYS`
2. `NEW_RELIC_AI_RETENTION_POLICY`
3. `retainSessionsDays` in `config.json` (a `null` here turns deletion off)
4. `retentionPolicy` in `config.json`
5. `default` (90 days)

A preset name that is not in the table logs a warning and falls through to the next level. Names are matched ignoring case and surrounding spaces.

Retention does not cover the local audit log. Audit files are never pruned automatically, so delete them yourself if your policy requires it.

## Environment Variable Reference

Most variables below set one config field. A row whose config field reads `None` has no config file key. A set variable outranks the config file key and the default. A CLI flag, where one exists, outranks both.

| Env var                               | Config key                  | Default                                  | Effect                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------- | --------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEW_RELIC_AI_MCP_APP_NAME`           | `appName`                   | `preflight`                              | Sets the `app_name` attribute on events sent to New Relic.                                                                                                                                                                                                                                                                               |
| `NEW_RELIC_AI_MODEL`                  | `model`                     | `claude-sonnet-4-6`                      | Model used to estimate cost when the session does not report one.                                                                                                                                                                                                                                                                        |
| `NEW_RELIC_AI_MCP_DEVELOPER`          | `developer`                 | Local user name                          | Developer name on session spans and the personal coaching view.                                                                                                                                                                                                                                                                          |
| `NEW_RELIC_AI_PROJECT_ID`             | `projectId`                 | Derived from the git remote              | Project identifier on events (`project_id`).                                                                                                                                                                                                                                                                                             |
| `NEW_RELIC_AI_TEAM_ID`                | `teamId`                    | None                                     | Team identifier on events (`team_id`).                                                                                                                                                                                                                                                                                                   |
| `NEW_RELIC_AI_ORG_ID`                 | `orgId`                     | None                                     | Organization identifier on events (`org_id`).                                                                                                                                                                                                                                                                                            |
| `NEW_RELIC_AI_MCP_ENABLED`            | `enabled`                   | `true`                                   | When `false`, the server exits at startup.                                                                                                                                                                                                                                                                                               |
| `NEW_RELIC_AI_HIGH_SECURITY`          | `highSecurity`              | `false`                                  | When `true`, forces content recording, pricing refresh, and headless install off. See [PRIVACY.md](../PRIVACY.md).                                                                                                                                                                                                                       |
| `NEW_RELIC_AI_MCP_RECORD_CONTENT`     | `recordContent`             | `false`                                  | When `true`, file contents, command output, and agent text are recorded. High security forces this to `false`. See [PRIVACY.md](../PRIVACY.md).                                                                                                                                                                                          |
| `NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH` | None                        | `10240`                                  | Read only by the hook collector. Applies only when `recordContent` is `true`. Longest recorded content, in characters, including tool input and output, error details, and the last assistant message. Longer text ends with `...[truncated]`. Clamped to 256 through 1048576. A value with no leading digits uses `10240`.              |
| `NEW_RELIC_AI_MCP_STORAGE_PATH`       | `storagePath`               | `~/.newrelic-preflight`                  | Directory for local data: session summaries, weekly summaries, and the pricing cache.                                                                                                                                                                                                                                                    |
| `NEW_RELIC_AI_MCP_BUFFER_PATH`        | `hookBufferPath`            | `<storagePath>/buffer-<sessionId>.jsonl` | Read only by the hook collector script, which writes every event to this one file. The server does not read it and drains the per-session default files, so setting it sends events where the server will not look.                                                                                                                      |
| `NEW_RELIC_AI_MCP_HARVEST_METRICS_MS` | `harvestIntervalMs.metrics` | `60000`                                  | Milliseconds between metric flushes to New Relic. Accepts 100 to 3600000.                                                                                                                                                                                                                                                                |
| `NEW_RELIC_AI_MCP_LOG_LEVEL`          | `logLevel`                  | `info`                                   | Sets the startup log level. Order: `--log-level`, this variable, `NEW_RELIC_AI_LOG_LEVEL`, the config file key, then `info`. An invalid value from any source is skipped. Logs go to stderr.                                                                                                                                             |
| `NEW_RELIC_AI_LOG_LEVEL`              | None                        | `info`                                   | The level the shared logger reads. The server sets it at startup to the resolved level, so an exported value counts only below `--log-level` and `NEW_RELIC_AI_MCP_LOG_LEVEL`.                                                                                                                                                           |
| `NEW_RELIC_AI_MCP_PROXY_UPSTREAMS`    | `proxyUpstreams`            | None                                     | JSON array of upstream MCP servers, used only in proxy mode. An invalid value is ignored in favor of the config file. See [Proxy HTTP Upstreams](#proxy-http-upstreams-https-required).                                                                                                                                                  |
| `NEW_RELIC_AI_SESSION_BUDGET_USD`     | `sessionBudgetUsd`          | None (no budget)                         | Positive USD limit per session. Budget warnings fire at 50, 80, and 100 percent.                                                                                                                                                                                                                                                         |
| `NEW_RELIC_AI_DAILY_BUDGET_USD`       | `dailyBudgetUsd`            | None (no budget)                         | Positive USD limit per local calendar day.                                                                                                                                                                                                                                                                                               |
| `NEW_RELIC_AI_WEEKLY_BUDGET_USD`      | `weeklyBudgetUsd`           | None (no budget)                         | Positive USD limit over a rolling 7 days.                                                                                                                                                                                                                                                                                                |
| `NEW_RELIC_AI_RETAIN_SESSIONS_DAYS`   | `retainSessionsDays`        | `90`                                     | Session summary, weekly summary and cost ledger files older than this many days are deleted. A value that is not a positive integer is ignored. Outranks `NEW_RELIC_AI_RETENTION_POLICY` and `retentionPolicy`. See [Data Retention](#data-retention).                                                                                   |
| `NEW_RELIC_AI_RETENTION_POLICY`       | `retentionPolicy`           | `default` (90 days)                      | Named preset for `retainSessionsDays`: `default`, `gdpr-minimisation`, `soc2-audit`, `hipaa-audit`, or `minimal`. An unknown name logs a warning and is ignored. Outranked by `NEW_RELIC_AI_RETAIN_SESSIONS_DAYS`, and outranks both `retainSessionsDays` and `retentionPolicy` in `config.json`. See [Data Retention](#data-retention). |
| `NEW_RELIC_AI_HOMELAB_URL`            | `homelabServerUrl`          | None                                     | URL of the homelab server that receives a copy of each hook event. Forwarding starts only when `NEW_RELIC_AI_HOMELAB_TOKEN` is also set. See [homelab.md](./homelab.md).                                                                                                                                                                 |
| `NEW_RELIC_AI_HOMELAB_TOKEN`          | `homelabToken`              | None                                     | Shared bearer token for the homelab server.                                                                                                                                                                                                                                                                                              |
| `NEW_RELIC_AI_HOMELAB_SERVER_PORT`    | `homelabServer.port`        | `7777`                                   | Port the homelab server listens on.                                                                                                                                                                                                                                                                                                      |
| `NEW_RELIC_AI_HOMELAB_BIND_ADDRESS`   | `homelabServer.bindAddress` | `0.0.0.0`                                | Address the homelab server binds to.                                                                                                                                                                                                                                                                                                     |
| `NEW_RELIC_AI_PLATFORM`               | None                        | None                                     | Names the platform that stamps hook events, for example `copilot` in the Copilot hook command. `MCP_CLIENT` outranks it. Claude Code is detected without it.                                                                                                                                                                             |
| `NEW_RELIC_AI_USAGE_REPORTS`          | `usageReports`              | None (asks)                              | `false` turns [usage reports](../PRIVACY.md#usage-reports-opt-in) off without asking the developer. `true` is ignored: only the developer's own yes turns them on.                                                                                                                                                                       |
| `NEW_RELIC_AI_USAGE_REPORTS_DEBUG`    | None                        | Unset                                    | When `1`, prints each usage report to stderr and sends nothing.                                                                                                                                                                                                                                                                          |
| `NEW_RELIC_AI_COPILOT_DIR`            | None                        | `~/.copilot`                             | Directory holding the Copilot app's `data.db`. Preflight reads it to detect the app and to read its token usage. Set it for a non-default install.                                                                                                                                                                                       |

---

## Setup Wizard — Environment Variable Pre-Fill

If `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_ACCOUNT_ID`, or `NEW_RELIC_API_KEY` are set in the environment when `preflight setup` is run, the wizard pre-fills those prompts and shows the env var name as the hint (`$NEW_RELIC_LICENSE_KEY`). Pressing Enter accepts the value — no copy-paste needed. This makes the wizard scriptable in CI pipelines or Docker-based dev environments where credentials are already injected as environment variables.

---

## Running `--local` Standalone (No `--stdio` Session)

The subagent transcript watcher runs in both `--stdio` and `--local` processes. A `--stdio` process watches only its own session; a `--local` process watches every session that does not already have a live `--stdio` owner, so a standalone deployment (container, systemd unit, Raspberry Pi, any platform with no MCP client to auto-launch `--stdio`) tracks subagent cost with no configuration. Set `NR_AI_ENABLE_SUBAGENT_WATCHER=0` to turn it off everywhere.

| Setting                         | What it does                                           | Default  |
| ------------------------------- | ------------------------------------------------------ | -------- |
| `NR_AI_ENABLE_SUBAGENT_WATCHER` | Set to `0` to disable subagent cost tracking entirely. | enabled  |
| `NR_AI_ENABLE_WORKFLOW_WATCHER` | Set to `1` to enable script-workflow tracking.         | disabled |
| `NR_AI_WATCHER_DISCOVERY_HOURS` | Cold-scan eligibility window for transcript discovery. | `24`     |

The watchers and the dashboard read transcripts from `$CLAUDE_CONFIG_DIR/projects` when that variable is set in the Preflight process's environment, else `~/.claude/projects`. A Claude Code that gets `CLAUDE_CONFIG_DIR` only from its settings `env` block is not detected; set it for Preflight as well.

---

## Local Alerts

Local-mode users get threshold alerting evaluated in-process, with no New Relic dependency. The engine reads rules from `~/.newrelic-preflight/alerts/rules.json`, evaluates them on a fixed cadence (default 30s), and surfaces firing/clearing events through the embedded dashboard.

**Setting up rules.** The `preflight setup` wizard offers to copy a starter rule set from `examples/local-alert-rules.json` into place when you choose local or both mode. Re-running setup never overwrites a user-edited rules file.

**Eight rule types:**

| Type                                                | What it checks                                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `cost.window`                                       | Cumulative spend in the named period (`session` / `today` / `week`) crosses a USD threshold. |
| `efficiency.below`                                  | Efficiency score has stayed under N for `windowSeconds` continuously.                        |
| `antipattern.count`                                 | More than N anti-patterns of a chosen type (or any type) in `windowSeconds`.                 |
| `latency.percentile`                                | p50/p95/p99 latency for a tool exceeds N ms.                                                 |
| `budget.session` / `budget.daily` / `budget.weekly` | Budget threshold reached for the named period (uses configured budget caps).                 |
| `tool.failure`                                      | Failure rate for a tool exceeds N% in `windowSeconds`.                                       |

**Channels.** Each rule has a `channels` array — `["banner"]` (default) shows a dismissible banner in the dashboard; `["banner", "os"]` also fires a native OS notification (macOS/Linux/Windows) when `alerts.osNotifications` is enabled in config. `[]` is silent (logged only).

**Alert log.** Every fire/clear is appended to `~/.newrelic-preflight/alerts/log.jsonl` (rotated at the configured retention size). The dashboard's "Recent alerts" panel reads this file.

**Live reload.** Editing `rules.json` reloads the rule set within ~200ms — no server restart needed. One malformed rule is logged and skipped; the rest keeps evaluating.

**Viewing and editing rules.** The dashboard's Alerts view has a Local Alert Rules panel listing each loaded rule with its threshold, severity, channels, and whether it is firing or disabled. You can enable or disable rules, edit their fields, add rules by type, and delete them, then save the whole list; the engine picks it up immediately. The panel reads `GET /api/alerts/rules` (404 when local alerts are off) and saves with `POST /api/alerts/rules`, which replaces the list after validating every rule. A save is refused if `rules.json` changed on disk since the page loaded, or if the file holds an invalid rule or is not valid JSON, so a save never drops rules you wrote by hand; in those cases the panel is read-only until you fix the file. Saving rewrites the file as plain JSON, so hand-formatting is not preserved.

**Configuration knobs** (under `alerts` in the config file or via env vars):

| Field                              | Env var                         | Default                                   |
| ---------------------------------- | ------------------------------- | ----------------------------------------- |
| `alerts.enabled`                   | `NR_AI_ALERTS_ENABLED`          | `true` outside cloud-only mode            |
| `alerts.evaluationIntervalSeconds` | `NR_AI_ALERTS_INTERVAL_SECONDS` | `30` (5–300)                              |
| `alerts.osNotifications`           | `NR_AI_ALERTS_OS_NOTIFICATIONS` | `false`                                   |
| `alerts.logRetentionMb`            | `NR_AI_ALERTS_LOG_RETENTION_MB` | `10` (1–1024)                             |
| `alerts.rulesPath`                 | `NR_AI_ALERTS_RULES_PATH`       | `~/.newrelic-preflight/alerts/rules.json` |

---

## Per-Developer Alerts

To deploy alert conditions scoped to a single developer identity — with separate thresholds and a personal policy distinct from the team one:

```bash
NEW_RELIC_API_KEY=NRAK-... NEW_RELIC_ACCOUNT_ID=12345 \
  preflight deploy-alerts --developer <your-name>
```

This creates a separate policy `AI Coding — Personal — <name>` from the JSON files in `alerts/conditions-personal/`, with `developer = '<name>'` injected into every NRQL query. Running without `--developer` deploys only the team policy; running with it deploys only the personal policy.

To remove just the personal policy:

```bash
NEW_RELIC_API_KEY=NRAK-... NEW_RELIC_ACCOUNT_ID=12345 \
  preflight deploy-alerts --teardown --developer <your-name>
```

### Override personal thresholds

Add an `alerts.personal` block to `~/.newrelic-preflight/config.json`:

```json
{
  "alerts": {
    "personal": {
      "dailyCostUsd": 3,
      "sessionCostUsd": 0.75,
      "efficiencyScoreMin": 35,
      "stuckLoopCountMax": 3
    }
  }
}
```

| Field                | Default | What it controls                                           |
| -------------------- | ------- | ---------------------------------------------------------- |
| `dailyCostUsd`       | `2`     | Daily cost alert threshold (USD)                           |
| `sessionCostUsd`     | `0.50`  | Per-session cost alert threshold (USD)                     |
| `efficiencyScoreMin` | `40`    | Alert when efficiency score stays below this for a session |
| `stuckLoopCountMax`  | `2`     | Alert when stuck loop count exceeds this per session       |

---

## Backfilling Session History

If you have existing NR telemetry but no local session files — for example, because you updated from a version that didn't persist sessions at shutdown — run the backfill script to seed your local history. This is required for `nr_observe_get_personal_insights` and the weekly summary tools to have data.

```bash
NEW_RELIC_API_KEY=NRAK-... NEW_RELIC_ACCOUNT_ID=12345 \
  npm run backfill:sessions -- \
  --developer <your-name> [--days 90] [--dry-run]
```

The script queries NR for your past sessions, reconstructs session summaries, writes them to `~/.newrelic-preflight/sessions/`, and regenerates weekly summaries. Sessions already present locally are skipped. Run `--dry-run` first to preview what would be written.

| Flag          | What it does                                        |
| ------------- | --------------------------------------------------- |
| `--developer` | Required. The developer name to query sessions for. |
| `--days`      | How far back to look. Default: 30.                  |
| `--dry-run`   | Preview output without writing any files.           |

---

## Terraform Deployment

A Terraform module in `terraform/` is an IaC alternative to the deploy scripts. It deploys all 9 dashboards via `newrelic_one_dashboard_json` and the full alert policy with all 10 conditions (5 shared + 5 personal). Use it for GitOps workflows or when you want Terraform state tracking.

### Prerequisites

Install [tfenv](https://github.com/tfutils/tfenv), then from the `terraform/` directory run:

```bash
tfenv install   # picks up terraform/.terraform-version (1.15.5)
terraform init
```

### Usage

```bash
cd terraform

TF_VAR_account_id=$NEW_RELIC_ACCOUNT_ID \
TF_VAR_api_key=$NEW_RELIC_API_KEY \
TF_VAR_developer=your-name \
terraform apply
```

`TF_VAR_*` is the standard Terraform way to pass variables from environment without touching the command line or committing credentials. You can also use a `.tfvars` file (gitignored) or `-var` flags.

### Variables

| Variable                        | Required | Default | Description                                                    |
| ------------------------------- | -------- | ------- | -------------------------------------------------------------- |
| `account_id`                    | Yes      | —       | New Relic account ID                                           |
| `api_key`                       | Yes      | —       | User API key (`NRAK-...`)                                      |
| `region`                        | No       | `US`    | `US` or `EU`                                                   |
| `staging`                       | No       | `false` | Target the New Relic staging environment                       |
| `developer`                     | No       | `""`    | Developer name — enables personal alert conditions when set    |
| `personal_daily_cost_usd`       | No       | `10`    | Personal daily cost alert threshold (USD)                      |
| `personal_session_cost_usd`     | No       | `5`     | Personal per-session cost alert threshold (USD)                |
| `personal_efficiency_score_min` | No       | `40`    | Alert when efficiency score drops below this                   |
| `personal_anti_pattern_max`     | No       | `10`    | Alert when anti-pattern count exceeds this per 5-minute window |
| `personal_stuck_loop_max`       | No       | `3`     | Alert when stuck loop count exceeds this per 5-minute window   |

### Teardown

```bash
TF_VAR_account_id=... TF_VAR_api_key=... terraform destroy
```

---

## Improving Your Tool Selection Score

`nr_observe_get_tool_selection_score` reports a 0–1 score based on three penalty categories. Here's what each one means and how to write prompts that avoid triggering them.

### Redundant reads

**Triggered when:** the same file is read 3 or more times in a session without an intervening edit or write to that file.

The first two reads of any file are always free. The penalty only applies from the third read onward when no edit or write to that file occurred between the previous read and the current one.

**How to avoid:** Front-load context in your prompt. Name the specific file and describe the change you want in a single request rather than asking exploratory questions first.

- Instead of: _"What's in cost-tracker.ts? ... What does getMetrics return? ... Now update it."_
- Use: _"In `src/metrics/cost-tracker.ts`, update the `getMetrics()` return type to include..."_

### Repeated failures

**Triggered when:** the same tool fails on consecutive calls (back-to-back failures of the same tool name).

A single failure followed by a success does not count. The streak resets only on a successful call to the same tool — calling a different tool between failures does not reset it.

**How to avoid:** When a tool call fails, provide corrective context in your next prompt rather than letting the AI retry identically.

- Instead of: _(letting the AI retry the same failing command)_
- Use: _"That failed because X isn't installed — use Y instead."_

### Unused large outputs

**Triggered when:** a tool returns 20,000 bytes or more and the output is never acted on. Discovery/search tools (`Grep`, `Glob`, `WebFetch`, `WebSearch`, and any MCP tool) are exempt entirely: their output is consumed by informing the agent's reasoning, not by producing a downstream edit, so requiring one would penalize ordinary investigation. For `Read`, the penalty is waived if the same file is subsequently edited or written in the session — in practice `Read` is almost always the tool this penalty applies to, though a handful of less common tool types get no such waiver either.

**How to avoid:** Prefer targeted reads over reading whole files you only need to skim once. This penalty is rare in practice — a single Read has to exceed ~20,000 bytes (a genuinely large file) and never lead to an edit of that same file.

### Normalization and score floor

Penalties are normalized against session size before being applied, one-sided: sessions of 15 calls or fewer apply the raw penalty as-is, while sessions above 15 calls have the raw penalty total scaled down by `15 / totalCalls`, so the same absolute number of violations counts for much less in a 1000-call session. This keeps busy sessions (e.g. many parallel subagent calls) from scoring worse than a short session with an identical defect rate, without the reverse effect of making short sessions score worse than before. After normalization, the score still won't drop below 0.3, so the metric is intended to track trends over time, not penalize individual sessions heavily.
