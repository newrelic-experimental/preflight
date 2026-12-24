import type { Logger } from '../core/index.js';

const WARN_INTERVAL_MS = 60_000;
/**
 * A key that keeps failing logs at least once per WARN_INTERVAL_MS, so a key
 * this long past its last log belongs to a source that stopped being tried.
 */
const STALE_MS = 5 * WARN_INTERVAL_MS;

interface KeyState {
  lastLoggedMs: number;
  suppressed: number;
}

/**
 * A warning for a failure the caller retries every poll: logged on the first
 * failure, then at most once a minute with the number suppressed since. A
 * success resets it, so the next failure is logged at once. Pass a key, such
 * as a file path, so one healthy source cannot reset another's throttle. A
 * new key drops the keys that have not logged for STALE_MS, so sources that
 * failed and were never tried again do not accumulate.
 */
export class ThrottledWarning {
  private readonly states = new Map<string, KeyState>();

  constructor(
    private readonly logger: Logger,
    private readonly message: string,
  ) {}

  warn(err: unknown, key = ''): void {
    const nowMs = Date.now();
    const state = this.states.get(key);
    if (state !== undefined && nowMs - state.lastLoggedMs < WARN_INTERVAL_MS) {
      state.suppressed += 1;
      return;
    }
    if (state === undefined) this.dropStale(nowMs);
    const error = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    this.logger.warn(this.message, {
      ...(typeof code === 'string' ? { code: code.slice(0, 80) } : {}),
      error: error.slice(0, 200),
      suppressed: state?.suppressed ?? 0,
    });
    this.states.set(key, { lastLoggedMs: nowMs, suppressed: 0 });
  }

  succeeded(key = ''): void {
    this.states.delete(key);
  }

  private dropStale(nowMs: number): void {
    for (const [key, state] of this.states) {
      if (nowMs - state.lastLoggedMs >= STALE_MS) this.states.delete(key);
    }
  }
}
