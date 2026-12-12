/**
 * The runner's inherited Preflight, New Relic, OTel and Claude Code variables. Shared by the
 * Jest global setup and playwright.config.ts so the two isolations cannot drift apart.
 */
export const INHERITED_SETTINGS_PATTERN = /^(NEW_RELIC_|NR_AI_|OTEL_|CLAUDE|MCP_CLIENT)/;

/**
 * The variables `git rev-parse --local-env-vars` prints. git exports GIT_DIR (and, for some
 * hooks, GIT_INDEX_FILE) to hook subprocesses, so a suite run from a pre-push or pre-commit
 * hook would otherwise point every fixture's `git init` at the developer's own repository and
 * turn it bare.
 */
export const GIT_REPO_LOCAL_VARS: ReadonlySet<string> = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
]);

/**
 * Credential-only variables the opt-in live tests (events-api, logs-api) read to decide
 * whether to run. They redirect no path and select no mode, so Jest keeps them. Playwright
 * still scrubs them: it starts a real server, and a license key there would ship the run's
 * telemetry to the developer's account.
 */
export const KEPT_CREDENTIALS: ReadonlySet<string> = new Set([
  'NEW_RELIC_LICENSE_KEY',
  'NEW_RELIC_ACCOUNT_ID',
]);
