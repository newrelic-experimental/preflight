import {
  execSync as nodeExecSync,
  type ExecSyncOptions,
  type ExecSyncOptionsWithStringEncoding,
} from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ReplayTimelineEntry, ToolCallRecord } from '../storage/types.js';
import {
  GitWorkspaceReporter,
  ReplaySessionCache,
  replaySessionToActivityRecords,
  type ReplayedActivity,
} from './git-workspace-reporter.js';
import { WorktreeIdentityResolver } from './git-workspace-identity.js';

// git sets GIT_DIR/GIT_WORK_TREE for hook subprocesses (e.g. a pre-push
// hook), which override `-C <dir>` and silently redirect every fixture call
// below to the real repo instead of the isolated temp dir under test.
// `delete process.env.GIT_DIR` does not reliably reach whatever these
// child processes actually inherit, so every call goes through this
// wrapper instead, which strips both via an explicit `env` option.
const CLEAN_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
};

function execSync(command: string, options: ExecSyncOptionsWithStringEncoding): string;
function execSync(command: string, options?: ExecSyncOptions): Buffer;
function execSync(
  command: string,
  options?: ExecSyncOptions | ExecSyncOptionsWithStringEncoding,
): Buffer | string {
  return nodeExecSync(command, {
    ...options,
    env: CLEAN_ENV,
  } as ExecSyncOptionsWithStringEncoding);
}

const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
afterAll(() => stderrSpy.mockRestore());

const makeRecord = (overrides?: Partial<ToolCallRecord>): ToolCallRecord => ({
  id: 'test-id',
  sessionId: 'test-session',
  toolName: 'Bash',
  toolUseId: 'tool-1',
  timestamp: 1000,
  durationMs: 100,
  success: true,
  ...overrides,
});

function initGitRepo(dir: string): void {
  execSync('git init', { cwd: dir });
  execSync('git config user.email "test@test.local"', { cwd: dir });
  execSync('git config user.name "Test User"', { cwd: dir });
  execSync('git commit --allow-empty -m "initial commit"', { cwd: dir });
}

function getCurrentBranch(dir: string): string {
  return execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir, encoding: 'utf-8' }).trim();
}

describe('GitWorkspaceReporter', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'git-ws-reporter-test-'));
  });

  afterEach(() => {
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('records a git commit tool call and reports it via report()', () => {
    const repoDir = join(tmpDir, 'repo');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const reporter = new GitWorkspaceReporter();
    reporter.recordToolCall(
      makeRecord({ command: 'git commit -m "test"', cwd: repoDir, timestamp: 5000 }),
    );

    const report = reporter.report({
      scope: { kind: 'all' },
      since: 0,
      until: Date.now() + 1000,
    });

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0].metrics.commitCount).toBe(1);
  });

  it('reports an amended call with its final outcome, however often the amend arrives', () => {
    const repoDir = join(tmpDir, 'repo-amend');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);
    const one = makeRecord({ id: 'c1', toolUseId: 'tu-1', command: 'git commit -m "one"' });
    const push = makeRecord({ id: 'p', toolUseId: 'tu-2', command: 'git push', timestamp: 2000 });
    const two = makeRecord({ id: 'c2', toolUseId: 'tu-3', command: 'git commit -m "two"' });

    const reporter = new GitWorkspaceReporter();
    reporter.recordToolCall({ ...one, cwd: repoDir });
    reporter.recordToolCall({ ...push, cwd: repoDir, success: false, errorType: 'timeout' });
    reporter.recordToolCall({ ...two, cwd: repoDir, timestamp: 3000 });
    for (let i = 0; i < 2; i++) {
      reporter.amendToolCall({ ...one, cwd: repoDir, success: false });
      reporter.amendToolCall({ ...push, cwd: repoDir, success: true });
    }

    const { metrics } = reporter.report({ scope: { kind: 'all' }, since: 0, until: 10_000 });
    expect([metrics.commitCount, metrics.pushCount, metrics.totalGitCommands]).toEqual([1, 1, 3]);
  });

  it("report() caps velocityMetrics.longestGapMs at the window's own `until`, not real now", () => {
    const repoDir = join(tmpDir, 'repo-past-window');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const oneDayMs = 86_400_000;
    const commitTimestamp = 1_000;
    const windowUntil = commitTimestamp + 3 * oneDayMs;

    const reporter = new GitWorkspaceReporter();
    reporter.recordToolCall(
      makeRecord({ command: 'git commit -m "test"', cwd: repoDir, timestamp: commitTimestamp }),
    );

    // A bounded past window ending 3 days after the commit — the gap since
    // that commit must be capped at 3 days, not stretched out to whatever
    // Date.now() happens to be when the test runs.
    const report = reporter.report({
      scope: { kind: 'all' },
      since: 0,
      until: windowUntil,
    });

    expect(report.rows).toHaveLength(1);
    expect(report.rows[0].metrics.velocityMetrics.longestGapMs).toBe(3 * oneDayMs);
  });

  it('report() echoes back the exact since/until it was called with', () => {
    const reporter = new GitWorkspaceReporter();
    const until = Date.now() + 1000;
    const report = reporter.report({ scope: { kind: 'all' }, since: 0, until });
    expect(report.since).toBe(0);
    expect(report.until).toBe(until);
  });

  it('knownWorkspaces() reflects a workspace even when the report window has no activity', () => {
    const repoDir = join(tmpDir, 'repo');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const reporter = new GitWorkspaceReporter();
    reporter.recordToolCall(
      makeRecord({ command: 'git commit -m "test"', cwd: repoDir, timestamp: 5000 }),
    );

    const emptyWindowReport = reporter.report({
      scope: { kind: 'all' },
      since: Date.now() + 60_000,
      until: Date.now() + 120_000,
    });

    expect(emptyWindowReport.rows).toHaveLength(0);

    const known = reporter.knownWorkspaces();
    expect(known.size).toBeGreaterThanOrEqual(1);
    const identity = new WorktreeIdentityResolver().resolve(repoDir);
    expect(known.get(identity!.worktreeKey)).toBeDefined();
  });

  describe('hydrateGitLog', () => {
    it('keys a hydrated commit to the target root worktreeKey and registers the identity', () => {
      const repoDir = join(tmpDir, 'repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const reporter = new GitWorkspaceReporter();
      const identity = new WorktreeIdentityResolver().resolve(repoDir);

      reporter.hydrateGitLog([
        {
          hash: 'abc123',
          timestamp: 5000,
          root: repoDir,
          repo: null,
          subject: 'a commit',
          url: null,
        },
      ]);

      const report = reporter.report({ scope: { kind: 'all' }, since: 0, until: 10_000 });
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].identity.worktreeKey).toBe(identity!.worktreeKey);
      expect(report.rows[0].metrics.commitCount).toBe(1);
      expect(reporter.knownWorkspaces().get(identity!.worktreeKey)).toBeDefined();
    });

    it('is idempotent — re-hydrating the same commit does not double-count it', () => {
      const repoDir = join(tmpDir, 'repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const reporter = new GitWorkspaceReporter();
      const commit = {
        hash: 'abc123',
        timestamp: 5000,
        root: repoDir,
        repo: null,
        subject: 'a commit',
        url: null,
      };

      reporter.hydrateGitLog([commit]);
      reporter.hydrateGitLog([commit]);

      const report = reporter.report({ scope: { kind: 'all' }, since: 0, until: 10_000 });
      expect(report.rows[0].metrics.commitCount).toBe(1);
    });

    it('skips a commit whose root cannot be resolved to a workspace identity', () => {
      const reporter = new GitWorkspaceReporter();

      reporter.hydrateGitLog([
        {
          hash: 'abc123',
          timestamp: 5000,
          root: join(tmpDir, 'not-a-repo'),
          repo: null,
          subject: 'a commit',
          url: null,
        },
      ]);

      const report = reporter.report({ scope: { kind: 'all' }, since: 0, until: 10_000 });
      expect(report.rows).toHaveLength(0);
    });
  });

  describe('sampleLiveState compare-ref ladder', () => {
    it('resolves ahead/behind and defaultBranch from a real configured upstream', () => {
      const remoteDir = join(tmpDir, 'remote.git');
      execSync(`mkdir -p "${remoteDir}"`);
      execSync('git init --bare', { cwd: remoteDir });

      const workDir = join(tmpDir, 'work');
      execSync(`git clone "${remoteDir}" "${workDir}"`);
      execSync('git config user.email "test@test.local"', { cwd: workDir });
      execSync('git config user.name "Test User"', { cwd: workDir });
      execSync('echo a > a.txt && git add a.txt && git commit -m "c1"', {
        cwd: workDir,
        shell: '/bin/bash',
      });
      const branch = getCurrentBranch(workDir);
      execSync(`git push origin ${branch}`, { cwd: workDir });

      const remoteWriterDir = join(tmpDir, 'remote-writer');
      execSync(`git clone "${remoteDir}" "${remoteWriterDir}"`);
      execSync('git config user.email "test@test.local"', { cwd: remoteWriterDir });
      execSync('git config user.name "Test User"', { cwd: remoteWriterDir });
      execSync('echo r1 >> a.txt && git add a.txt && git commit -m "remote-1"', {
        cwd: remoteWriterDir,
        shell: '/bin/bash',
      });
      execSync('echo r2 >> a.txt && git add a.txt && git commit -m "remote-2"', {
        cwd: remoteWriterDir,
        shell: '/bin/bash',
      });
      execSync(`git push origin ${branch}`, { cwd: remoteWriterDir });

      execSync('git fetch origin', { cwd: workDir });
      execSync('echo l1 >> a.txt && git add a.txt && git commit -m "local-1"', {
        cwd: workDir,
        shell: '/bin/bash',
      });
      execSync(`git branch --set-upstream-to=origin/${branch} ${branch}`, { cwd: workDir });

      const identityResolver = new WorktreeIdentityResolver();
      const identity = identityResolver.resolve(workDir);
      expect(identity).not.toBeNull();
      expect(identity!.branch).toBe(branch);

      const reporter = new GitWorkspaceReporter();
      const liveState = reporter.sampleLiveState(identity!);

      expect(liveState.defaultBranch).toBe(branch);
      expect(liveState.behind).toBe(2);
      expect(liveState.ahead).toBe(1);
    });

    it('falls through to null ahead/behind/defaultBranch with no upstream and no origin/HEAD', () => {
      const repoDir = join(tmpDir, 'no-remote-repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const identityResolver = new WorktreeIdentityResolver();
      const identity = identityResolver.resolve(repoDir);
      expect(identity).not.toBeNull();

      const reporter = new GitWorkspaceReporter();
      const liveState = reporter.sampleLiveState(identity!);

      expect(liveState.branch).toBe(identity!.branch);
      expect(liveState.defaultBranch).toBeNull();
      expect(liveState.ahead).toBeNull();
      expect(liveState.behind).toBeNull();
    });
  });

  it('caches sampleLiveState per worktreeKey within the TTL window', () => {
    const repoDir = join(tmpDir, 'ttl-repo');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const identityResolver = new WorktreeIdentityResolver();
    const identity1 = identityResolver.resolve(repoDir);
    expect(identity1).not.toBeNull();
    const originalBranch = identity1!.branch;

    const reporter = new GitWorkspaceReporter();
    const firstSample = reporter.sampleLiveState(identity1!);
    expect(firstSample.branch).toBe(originalBranch);

    execSync('git checkout -b other-branch', { cwd: repoDir });

    // Resolve fresh (a brand-new resolver instance, so its own 30s branch TTL
    // doesn't mask the change) — worktreeKey is unaffected by which branch is
    // checked out, so this identity2 shares identity1's cache key.
    const identity2 = new WorktreeIdentityResolver().resolve(repoDir);
    expect(identity2!.branch).toBe('other-branch');
    expect(identity2!.worktreeKey).toBe(identity1!.worktreeKey);

    const secondSample = reporter.sampleLiveState(identity2!);
    // Still within the (default, 5 minute) TTL window — the cached sample
    // from identity1 wins, proving the cache was consulted rather than
    // re-sampled against the now-current branch.
    expect(secondSample.branch).toBe(originalBranch);
    expect(secondSample.branch).not.toBe('other-branch');
  });

  describe('replaySessionToActivityRecords', () => {
    it("re-classifies a timeline into git and edit records of the timeline's session", () => {
      const repoDir = join(tmpDir, 'replay-repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "replayed"',
          cwd: repoDir,
        },
        {
          timestamp: 2000,
          toolName: 'Edit',
          durationMs: 20,
          success: true,
          filePath: '/some/file.ts',
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const { records } = replaySessionToActivityRecords(
        { sessionId: 'sess-1', timeline },
        identityResolver,
      );

      expect(records).toHaveLength(2);

      expect(records.map((r) => [r.kind, r.sessionId]).sort()).toEqual([
        ['edit', 'sess-1'],
        ['git', 'sess-1'],
      ]);
    });

    it('resolves to the unattributed workspaceKey for an entry with no cwd', () => {
      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Edit',
          durationMs: 20,
          success: true,
          filePath: '/some/file.ts',
          // no cwd — a session persisted before that field existed.
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const { records } = replaySessionToActivityRecords(
        { sessionId: 'sess-no-cwd', timeline },
        identityResolver,
      );

      expect(records).toHaveLength(1);
      expect(records[0].workspaceKey).toBe('unattributed');
    });

    it('falls back to a synthetic unresolved-repo identity when repoName is known but cwd is not', () => {
      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Edit',
          durationMs: 20,
          success: true,
          filePath: '/some/file.ts',
          // no cwd, but the session still knows which repo it ran in.
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const { records, identities } = replaySessionToActivityRecords(
        { sessionId: 'sess-repo-only', timeline, repoName: 'acme/widgets' },
        identityResolver,
      );

      expect(records).toHaveLength(1);
      const fallbackKey = 'unresolved-repo:acme/widgets';
      expect(records[0].workspaceKey).toBe(fallbackKey);

      const identity = identities.get(fallbackKey);
      expect(identity).toBeDefined();
      expect(identity!.repoName).toBe('acme/widgets');
      expect(identity!.worktreeRoot).toBeNull();
      expect(identity!.branch).toBeNull();
    });

    it('leaves already-resolved entries alone even when repoName fallback is available', () => {
      const repoDir = join(tmpDir, 'repo-with-cwd');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "replayed"',
          cwd: repoDir,
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const { records, identities } = replaySessionToActivityRecords(
        { sessionId: 'sess-mixed', timeline, repoName: 'acme/widgets' },
        identityResolver,
      );

      expect(records).toHaveLength(1);
      expect(records[0].workspaceKey).not.toBe('unresolved-repo:acme/widgets');
      const realIdentity = identityResolver.resolve(repoDir);
      expect(records[0].workspaceKey).toBe(realIdentity!.worktreeKey);
      expect(identities.has('unresolved-repo:acme/widgets')).toBe(false);
    });

    it('produces stable ids across repeated replays, so ingesting both is idempotent', () => {
      const repoDir = join(tmpDir, 'idempotent-repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "replayed"',
          cwd: repoDir,
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const session = { sessionId: 'sess-idempotent', timeline };
      const firstPass = replaySessionToActivityRecords(session, identityResolver);
      const secondPass = replaySessionToActivityRecords(session, identityResolver);

      expect(firstPass.records.map((r) => r.recordId)).toEqual(
        secondPass.records.map((r) => r.recordId),
      );

      const reporter = new GitWorkspaceReporter();
      reporter.ingestRecords(firstPass.records, firstPass.identities);
      reporter.ingestRecords(secondPass.records, secondPass.identities);

      const report = reporter.report({
        scope: { kind: 'all' },
        since: 0,
        until: Date.now() + 60_000,
      });

      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].metrics.commitCount).toBe(1);
    });

    const oneCommitSession = (sessionId: string, repoName: string, cwd?: string) => ({
      sessionId,
      repoName,
      timeline: [
        {
          timestamp: 1000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "replayed"',
          ...(cwd !== undefined && { cwd }),
        },
      ] satisfies ReplayTimelineEntry[],
    });

    it('report() files a synthetic unresolved-repo row under the real repoKey once a resolved worktree of the same repoName is known', () => {
      const repoDir = join(tmpDir, 'named-repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);
      execSync('git remote add origin git@github.com:acme/widgets.git', { cwd: repoDir });

      const identityResolver = new WorktreeIdentityResolver();
      const resolved = replaySessionToActivityRecords(
        oneCommitSession('sess-resolved', 'acme/widgets', repoDir),
        identityResolver,
      );
      const unresolved = replaySessionToActivityRecords(
        oneCommitSession('sess-unresolved', 'acme/widgets'),
        identityResolver,
      );
      const realRepoKey = identityResolver.resolve(repoDir)!.repoKey;

      const report = new GitWorkspaceReporter().report({
        scope: { kind: 'repo', id: realRepoKey },
        since: 0,
        until: Date.now() + 60_000,
        historical: [...resolved.records, ...unresolved.records],
        historicalIdentities: new Map([...resolved.identities, ...unresolved.identities]),
      });

      expect(report.rows).toHaveLength(2);
      expect(report.rows.every((r) => r.identity.repoKey === realRepoKey)).toBe(true);
      expect(
        report.rows.some((r) => r.identity.worktreeKey === 'unresolved-repo:acme/widgets'),
      ).toBe(true);
      expect(report.metrics.commitCount).toBe(2);
    });

    it('report() leaves a synthetic unresolved-repo row on its own key when no resolved worktree shares its repoName', () => {
      const unresolved = replaySessionToActivityRecords(
        oneCommitSession('sess-only-unresolved', 'acme/orphan'),
        new WorktreeIdentityResolver(),
      );

      const report = new GitWorkspaceReporter().report({
        scope: { kind: 'all' },
        since: 0,
        until: Date.now() + 60_000,
        historical: unresolved.records,
        historicalIdentities: unresolved.identities,
      });

      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].identity.repoKey).toBe('unresolved-repo:acme/orphan');
    });

    it('report() dedupes historical records against what is already live, not just what ingestRecords already deduped', () => {
      // Mirrors the real shape of the bug: a session already ingested live
      // (e.g. at daemon startup, via ingestRecords) gets independently
      // re-replayed and passed as `historical` on a request for a window
      // that also covers today — report() must not double-count it just
      // because the two record arrays never touched the same ActivityStore.
      const repoDir = join(tmpDir, 'historical-overlap-repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "replayed"',
          cwd: repoDir,
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const session = { sessionId: 'sess-overlap', timeline };
      const replayed = replaySessionToActivityRecords(session, identityResolver);

      const reporter = new GitWorkspaceReporter();
      // Already live, e.g. from startup replay.
      reporter.ingestRecords(replayed.records, replayed.identities);

      // The SAME session, re-replayed fresh (as the API route does per
      // request) and passed as `historical` — same recordId, different array.
      const replayedAgain = replaySessionToActivityRecords(session, identityResolver);
      const report = reporter.report({
        scope: { kind: 'all' },
        since: 0,
        until: Date.now() + 60_000,
        historical: replayedAgain.records,
        historicalIdentities: replayedAgain.identities,
      });

      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].metrics.commitCount).toBe(1);
    });

    it('report() excludes historical activity that falls outside [since, until), even from a session that started inside the window', () => {
      // A bounded past window (e.g. "yesterday") must not count activity that
      // happened after `until` just because it came from the same session's
      // timeline — replaySessionToActivityRecords hands back the WHOLE
      // timeline regardless of the window being queried, so report() itself
      // has to do the bounding for `historical` the same way ActivityStore
      // already does for live records.
      const repoDir = join(tmpDir, 'historical-window-bound-repo');
      execSync(`mkdir -p "${repoDir}"`);
      initGitRepo(repoDir);

      const timeline: ReplayTimelineEntry[] = [
        {
          timestamp: 1000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "inside window"',
          cwd: repoDir,
        },
        {
          timestamp: 5000,
          toolName: 'Bash',
          durationMs: 50,
          success: true,
          command: 'git commit -m "after window closed"',
          cwd: repoDir,
        },
      ];

      const identityResolver = new WorktreeIdentityResolver();
      const session = { sessionId: 'sess-window-bound', timeline };
      const replayed = replaySessionToActivityRecords(session, identityResolver);

      const reporter = new GitWorkspaceReporter();
      const report = reporter.report({
        scope: { kind: 'all' },
        since: 0,
        until: 3000,
        historical: replayed.records,
        historicalIdentities: replayed.identities,
      });

      expect(report.rows).toHaveLength(1);
      expect(report.rows[0].metrics.commitCount).toBe(1);
    });
  });

  describe('a call counts once across its live and saved copies, and only within its session', () => {
    // Some providers number call ids per conversation, so two sessions can carry the same one.
    const SHARED_ID = 'functions.bash:0';
    const resolver = new WorktreeIdentityResolver();
    const makeRepo = (name: string): string => {
      const dir = join(tmpDir, name);
      execSync(`mkdir -p "${dir}"`);
      initGitRepo(dir);
      return dir;
    };
    const commitCall = (
      sessionId: string,
      cwd: string,
      timestamp: number,
      toolUseId = SHARED_ID,
    ): ToolCallRecord =>
      makeRecord({
        id: toolUseId,
        sessionId,
        toolUseId,
        cwd,
        timestamp,
        command: 'git commit -m wip',
      });
    const replaySaved = (call: ToolCallRecord): ReplayedActivity =>
      replaySessionToActivityRecords(
        {
          sessionId: call.sessionId!,
          timeline: [
            {
              timestamp: call.timestamp,
              toolUseId: call.toolUseId,
              toolName: call.toolName,
              durationMs: call.durationMs,
              success: call.success,
              cwd: call.cwd as string,
              command: call.command as string,
            },
          ],
        },
        resolver,
      );
    const commitCount = (reporter: GitWorkspaceReporter, saved: ReplayedActivity[] = []) =>
      reporter.report({
        scope: { kind: 'all' },
        since: 0,
        until: Date.now() + 1000,
        historical: saved.flatMap((s) => s.records),
        historicalIdentities: new Map(saved.flatMap((s) => [...s.identities])),
      }).metrics.commitCount;

    it('counts each call of a session saved before calls carried an id', () => {
      const repo = makeRepo('saved-without-ids');
      const timeline = [1000, 2000].map((timestamp) => ({
        timestamp,
        toolName: 'Bash',
        durationMs: 10,
        success: true,
        cwd: repo,
        command: 'git commit -m wip',
      }));

      expect(
        commitCount(new GitWorkspaceReporter(), [
          replaySessionToActivityRecords({ sessionId: 'sess', timeline }, resolver),
        ]),
      ).toBe(2);
    });

    it('counts a live call once after its session is saved', () => {
      const repo = makeRepo('saved-live');
      const reporter = new GitWorkspaceReporter({ identityResolver: resolver });
      const call = commitCall('sess', repo, 1000, 'toolu_unique');
      reporter.recordToolCall(call);

      expect(commitCount(reporter, [replaySaved(call)])).toBe(1);
    });

    it('counts both calls when a saved session and a different live session share an id', () => {
      const repo = makeRepo('saved-and-live');
      const reporter = new GitWorkspaceReporter({ identityResolver: resolver });
      reporter.recordToolCall(commitCall('sess-live', repo, 2000));

      expect(commitCount(reporter, [replaySaved(commitCall('sess-old', repo, 1000))])).toBe(2);
    });

    it('counts both calls when a saved session in one repo and a live one in another share an id', () => {
      const reporter = new GitWorkspaceReporter({ identityResolver: resolver });
      reporter.recordToolCall(commitCall('sess-live', makeRepo('live-repo'), 2000));
      const saved = replaySaved(commitCall('sess-old', makeRepo('saved-repo'), 1000));

      expect(commitCount(reporter, [saved])).toBe(2);
    });

    it('counts both calls when two saved sessions that share an id are replayed at startup', () => {
      const repo = makeRepo('two-saved');
      const reporter = new GitWorkspaceReporter({ identityResolver: resolver });
      for (const call of [commitCall('s1', repo, 1000), commitCall('s2', repo, 2000)]) {
        const replayed = replaySaved(call);
        reporter.ingestRecords(replayed.records, replayed.identities);
      }

      expect(commitCount(reporter)).toBe(2);
    });

    it('counts each call once when a correction saves the guessed session and the corrected one reuses its id', () => {
      const repo = makeRepo('corrected');
      const guessed = commitCall('guessed-session', repo, 1000);
      const corrected = commitCall('corrected-session', repo, 2000);
      const live = new GitWorkspaceReporter({ identityResolver: resolver });
      live.recordToolCall(guessed);
      live.recordToolCall(corrected);
      const restarted = new GitWorkspaceReporter({ identityResolver: resolver });
      for (const call of [guessed, corrected]) {
        const replayed = replaySaved(call);
        restarted.ingestRecords(replayed.records, replayed.identities);
      }

      expect(commitCount(live, [replaySaved(guessed), replaySaved(corrected)])).toBe(2);
      expect(commitCount(restarted, [replaySaved(guessed), replaySaved(corrected)])).toBe(2);
    });
  });
});

describe('ReplaySessionCache', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'git-ws-reporter-cache-test-'));
  });

  afterEach(() => {
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reuses the cached replay for a second call on the same completed session, without re-resolving identity', () => {
    const repoDir = join(tmpDir, 'cached-repo');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const timeline: ReplayTimelineEntry[] = [
      {
        timestamp: 1000,
        toolName: 'Bash',
        durationMs: 50,
        success: true,
        command: 'git commit -m "replayed"',
        cwd: repoDir,
      },
    ];
    const session = { sessionId: 'sess-completed', outcome: 'completed', timeline };

    const identityResolver = new WorktreeIdentityResolver();
    const resolveSpy = jest.spyOn(identityResolver, 'resolve');
    const cache = new ReplaySessionCache();

    const first = cache.replay(session, identityResolver);
    const callsAfterFirstReplay = resolveSpy.mock.calls.length;
    expect(callsAfterFirstReplay).toBeGreaterThan(0);

    const second = cache.replay(session, identityResolver);

    expect(resolveSpy).toHaveBeenCalledTimes(callsAfterFirstReplay);
    expect(second).toBe(first);
    expect(second.records.map((r) => r.recordId)).toEqual(first.records.map((r) => r.recordId));
  });

  it('replays the later calls of a session that completes again after a resume', () => {
    const repoDir = join(tmpDir, 'resumed-repo');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const firstCall: ReplayTimelineEntry = {
      timestamp: 1000,
      toolName: 'Bash',
      durationMs: 50,
      success: true,
      command: 'git commit -m "before resume"',
      cwd: repoDir,
    };
    const laterCall: ReplayTimelineEntry = {
      timestamp: 3000,
      toolName: 'Bash',
      durationMs: 50,
      success: true,
      command: 'git commit -m "after resume"',
      cwd: repoDir,
    };
    const completedFirst = {
      sessionId: 'sess-resumed',
      outcome: 'completed',
      endTime: 1500,
      toolCallCount: 1,
      timeline: [firstCall],
    };
    const completedAgain = {
      sessionId: 'sess-resumed',
      outcome: 'completed',
      endTime: 3500,
      toolCallCount: 2,
      timeline: [firstCall, laterCall],
    };

    const identityResolver = new WorktreeIdentityResolver();
    const cache = new ReplaySessionCache();

    expect(cache.replay(completedFirst, identityResolver).records).toHaveLength(1);
    expect(cache.replay(completedAgain, identityResolver).records).toHaveLength(2);
  });

  it('always re-replays a session that is not yet completed, since its file can still be rewritten', () => {
    const repoDir = join(tmpDir, 'in-progress-repo');
    execSync(`mkdir -p "${repoDir}"`);
    initGitRepo(repoDir);

    const timeline: ReplayTimelineEntry[] = [
      {
        timestamp: 1000,
        toolName: 'Bash',
        durationMs: 50,
        success: true,
        command: 'git commit -m "replayed"',
        cwd: repoDir,
      },
    ];
    const session = { sessionId: 'sess-in-progress', outcome: 'in progress', timeline };

    const identityResolver = new WorktreeIdentityResolver();
    const resolveSpy = jest.spyOn(identityResolver, 'resolve');
    const cache = new ReplaySessionCache();

    cache.replay(session, identityResolver);
    const callsAfterFirstReplay = resolveSpy.mock.calls.length;
    expect(callsAfterFirstReplay).toBeGreaterThan(0);

    cache.replay(session, identityResolver);
    expect(resolveSpy.mock.calls.length).toBeGreaterThan(callsAfterFirstReplay);
  });
});
