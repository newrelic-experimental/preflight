/**
 * Shape of one recorded platform session, shared by the loader and the
 * capture script that writes the files. Holds no filesystem access so both can
 * import it.
 */
import { z } from 'zod';

export const FIXTURE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

const FixtureEventSchema = z.object({
  hook: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

const PlatformFixtureSchema = z.object({
  meta: z.object({
    platform: z.string().regex(FIXTURE_NAME_PATTERN),
    surface: z.enum(['cli', 'ide', 'app', 'sdk']),
    toolVersion: z.string().min(1),
    capturedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    scenario: z.string().regex(FIXTURE_NAME_PATTERN),
    description: z.string().min(1),
    /** Whether the platform's payload names its own hook event or the capture script had to infer it. */
    hookLabelSource: z.enum(['payload', 'inferred-from-payload-shape', 'hook-command']),
  }),
  /** Names only, never values, of platform-specific env vars the hook process saw. */
  hookEnvNames: z.array(z.string()),
  events: z.array(FixtureEventSchema).min(1),
});

export type PlatformFixture = z.infer<typeof PlatformFixtureSchema>;
export type FixtureEvent = PlatformFixture['events'][number];

export function parsePlatformFixture(raw: unknown): PlatformFixture {
  return PlatformFixtureSchema.parse(raw);
}

/**
 * The `input` object of an opencode plugin event (`{tool, sessionID, callID}`,
 * plus `args` after the call), which holds the ids other platforms send at the top.
 */
export function pluginInput(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const { input } = payload;
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}
