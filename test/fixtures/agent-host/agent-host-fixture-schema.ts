/**
 * Shape of one recorded VS Code agent-host session: the rows its two SQLite
 * files held, the Copilot CLI's own per-call usage rows for the same session,
 * and the hook payloads the repository-level hooks file received. Holds no
 * filesystem access so the loader, the builder and the capture script can all
 * import it.
 */
import { z } from 'zod';

import { FIXTURE_NAME_PATTERN } from '../platforms/platform-fixture-schema.js';

const FixtureEventSchema = z.object({
  hook: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

const TokenTotalsSchema = z.object({
  model: z.string(),
  inputTokens: z.number(),
  cachedTokens: z.number(),
  outputTokens: z.number(),
});

const ModelCallSchema = z.object({
  schemaVersion: z.number(),
  sdkSessionId: z.string(),
  eventId: z.string(),
  apiCallId: z.string(),
  providerCallId: z.string(),
  serviceRequestId: z.string(),
  model: z.string(),
  durationMs: z.number(),
  timeToFirstTokenMs: z.number(),
  outputTtftMs: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
});

/** The `usage` JSON of one `turn_usage` row, reduced to the fields the fixture keeps. */
export const UsageBlobSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  model: z.string(),
  _meta: z.object({
    // The key is the literal string "vscode.modelCall", not a nested object.
    'vscode.modelCall': ModelCallSchema,
    cost: z.number(),
    copilotUsage: z.object({
      totalNanoAiu: z.number(),
      sessionTotalNanoAiu: z.number(),
      sessionAiCreditsStatus: z.string(),
    }),
    turnTokenTotals: z.array(TokenTotalsSchema),
    directTurnTokenTotals: z.array(TokenTotalsSchema),
    directCopilotUsage: z.object({ totalNanoAiu: z.number() }),
  }),
});

export const CliUsageEventSchema = z.object({
  id: z.number(),
  turn_index: z.number(),
  event_id: z.string(),
  model: z.string(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_tokens: z.number(),
  cache_write_tokens: z.number(),
  reasoning_tokens: z.number(),
  total_nano_aiu: z.number(),
  request_multiplier: z.number(),
  duration_ms: z.number(),
  initiator: z.string(),
  finish_reason: z.string(),
  token_details: z.array(
    z.object({
      tokenType: z.string(),
      tokenCount: z.number(),
      costPerBatch: z.number(),
      batchSize: z.number(),
      model: z.string(),
    }),
  ),
});

export const SessionRowSchema = z.object({
  session_uri: z.string(),
  provider: z.string(),
  start_time: z.number(),
  payload_version: z.number(),
  modified_time: z.number(),
});

const AgentHostFixtureSchema = z.object({
  meta: z.object({
    platform: z.literal('vscode-agent-host'),
    vscodeVersion: z.string().min(1),
    copilotCliVersion: z.string().min(1),
    capturedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    scenario: z.string().regex(FIXTURE_NAME_PATTERN),
    description: z.string().min(1),
    /** What the recording held and the fixture leaves out, and why. */
    omitted: z.array(z.string()),
  }),
  /** `agent-host.db`: the one `sessions_v2` row for the session. */
  agentHost: z.object({
    sessionsV2Ddl: z.string(),
    session: SessionRowSchema,
  }),
  /** `agentSessionData/<session id>/session.db`: the `turns` and `turn_usage` tables. */
  sessionDb: z.object({
    turnsDdl: z.string(),
    turnUsageDdl: z.string(),
    turns: z.array(z.object({ id: z.string(), event_id: z.string() })),
    /** In `rowid` order, which is not contiguous: a row is replaced, not appended. */
    turnUsage: z.array(
      z.object({ rowid: z.number(), turn_id: z.string(), usage: UsageBlobSchema }),
    ),
  }),
  /** `~/.copilot/session-store.db` `assistant_usage_events`: one row per model call. */
  cliSessionStore: z.object({ assistantUsageEvents: z.array(CliUsageEventSchema) }),
  hookEvents: z.array(FixtureEventSchema).min(1),
});

export type AgentHostFixture = z.infer<typeof AgentHostFixtureSchema>;
export type UsageBlob = z.infer<typeof UsageBlobSchema>;
export type CliUsageEvent = z.infer<typeof CliUsageEventSchema>;

export function parseAgentHostFixture(raw: unknown): AgentHostFixture {
  return AgentHostFixtureSchema.parse(raw);
}
