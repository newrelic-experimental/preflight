import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  resolveSessionId,
  resolveFromJobDir,
  resolveFromBreadcrumb,
  sessionBreadcrumbs,
  resolveFromCwd,
  resolveFromAncestorBreadcrumb,
  nextDelayMs,
  isSyntheticSessionId,
  isUnscopedAggregatorSessionId,
  watchPpidBreadcrumb,
  watchCwdBreadcrumbForCorrection,
  readJobState,
  readTranscriptTitle,
  findLastAiTitleInText,
  resolveSessionName,
  sessionNameSourceRank,
  shouldReplaceSessionName,
  sanitizeCwdForFilename,
} from './session-resolver.js';
import type { ExecFileSyncFn } from './process-ancestry.js';
import { __resetLogLevelCache } from '../core/logger.js';
import { redactSensitive } from '../config.js';
import { createDefaultRegistry } from '../platforms/platform-registry.js';
import { sessionBreadcrumbWriters } from '../platforms/types.js';

/** Above every platform's pid_max, so `kill(pid, 0)` always reports ESRCH. */
const DEAD_PID = 2_147_483_646;

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(tmpdir(), `nr-resolver-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  stderrSpy.mockRestore();
  if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

describe('session-resolver', () => {
  describe('resolveFromJobDir()', () => {
    it('returns null when CLAUDE_JOB_DIR is null/undefined/empty', () => {
      expect(resolveFromJobDir(null)).toBeNull();
      expect(resolveFromJobDir(undefined)).toBeNull();
      expect(resolveFromJobDir('')).toBeNull();
    });

    it('returns null when state.json does not exist', () => {
      expect(resolveFromJobDir(tmpDir)).toBeNull();
    });

    it('returns null when state.json is not valid JSON', () => {
      writeFileSync(resolve(tmpDir, 'state.json'), 'not json');
      expect(resolveFromJobDir(tmpDir)).toBeNull();
    });

    it('extracts the session UUID from linkScanPath basename', () => {
      writeFileSync(
        resolve(tmpDir, 'state.json'),
        JSON.stringify({
          linkScanPath: '/some/dir/abc-123-def.jsonl',
        }),
      );
      expect(resolveFromJobDir(tmpDir)).toBe('abc-123-def');
    });

    it('allows values whose basename passes SESSION_ID_RE (path-traversal chars stripped by basename)', () => {
      writeFileSync(
        resolve(tmpDir, 'state.json'),
        JSON.stringify({
          linkScanPath: '/some/dir/../../bad.jsonl',
        }),
      );
      // basename of "../../bad.jsonl" gives "bad" which IS valid — but the
      // value passed before basename was suspicious; the regex enforces the
      // safe character class either way.
      expect(resolveFromJobDir(tmpDir)).toBe('bad');
    });

    it('rejects when basename contains a path separator (defensive)', () => {
      writeFileSync(
        resolve(tmpDir, 'state.json'),
        JSON.stringify({ linkScanPath: 'no-extension-no-slash' }),
      );
      // Basename includes the whole string; valid UUID pattern matches.
      expect(resolveFromJobDir(tmpDir)).toBe('no-extension-no-slash');
    });

    it('returns null when linkScanPath is missing', () => {
      writeFileSync(resolve(tmpDir, 'state.json'), JSON.stringify({ other: 'field' }));
      expect(resolveFromJobDir(tmpDir)).toBeNull();
    });
  });

  describe('resolveFromBreadcrumb()', () => {
    it('returns null when ppid is invalid', () => {
      expect(resolveFromBreadcrumb(tmpDir, 0)).toBeNull();
      expect(resolveFromBreadcrumb(tmpDir, undefined)).toBeNull();
      expect(resolveFromBreadcrumb(tmpDir, -1)).toBeNull();
    });

    it('returns null when breadcrumb file is missing', () => {
      expect(resolveFromBreadcrumb(tmpDir, 99999)).toBeNull();
    });

    it('returns the trimmed sessionId from <storage>/session-by-ppid/<ppid>.txt', () => {
      const ppid = 12345;
      mkdirSync(resolve(tmpDir, 'session-by-ppid'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`), 'sess-from-breadcrumb\n');
      expect(resolveFromBreadcrumb(tmpDir, ppid)).toBe('sess-from-breadcrumb');
    });

    it('returns null when breadcrumb content fails the regex', () => {
      const ppid = 12345;
      mkdirSync(resolve(tmpDir, 'session-by-ppid'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`), 'has spaces');
      expect(resolveFromBreadcrumb(tmpDir, ppid)).toBeNull();
    });

    it('rejects a breadcrumb whose mtime predates the given process start time', () => {
      const ppid = 4242;
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });
      const breadcrumbPath = resolve(breadcrumbDir, `${ppid}.txt`);
      writeFileSync(breadcrumbPath, 'sess-stale-leftover');

      // Simulate the breadcrumb having been written well before "now" by
      // backdating its mtime, then asking for a process that started later.
      const oldMs = Date.now() - 60_000;
      utimesSync(breadcrumbPath, oldMs / 1000, oldMs / 1000);

      const processStartMs = Date.now(); // this "process" started after the breadcrumb was written
      expect(resolveFromBreadcrumb(tmpDir, ppid, processStartMs)).toBeNull();
    });

    it('accepts a breadcrumb whose mtime is at or after the given process start time', () => {
      const ppid = 4243;
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });
      const breadcrumbPath = resolve(breadcrumbDir, `${ppid}.txt`);
      writeFileSync(breadcrumbPath, 'sess-fresh');

      const processStartMs = Date.now() - 60_000; // this "process" started well before the write
      expect(resolveFromBreadcrumb(tmpDir, ppid, processStartMs)).toBe('sess-fresh');
    });
  });

  describe('resolveFromCwd()', () => {
    it('returns null when cwd is missing or empty', () => {
      expect(resolveFromCwd(tmpDir, undefined)).toBeNull();
      expect(resolveFromCwd(tmpDir, '')).toBeNull();
    });

    it('returns null when breadcrumb file is missing', () => {
      expect(resolveFromCwd(tmpDir, '/projects/missing')).toBeNull();
    });

    it('returns the trimmed sessionId from <storage>/session-by-cwd/<sanitized-cwd>.txt', () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-cwd', '-projects-test.txt'), 'sess-from-cwd\n');
      expect(resolveFromCwd(tmpDir, '/projects/test')).toBe('sess-from-cwd');
    });

    it('sanitizes a backslash-separated (Windows) cwd the same way as the collector', () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-cwd', 'C--Users-test-myproject.txt'), 'sess-win');
      expect(resolveFromCwd(tmpDir, 'C:\\Users\\test\\myproject')).toBe('sess-win');
    });

    it('resolves correctly when cwd contains a Windows drive letter with colon', () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-cwd', 'C--Users-test-myproject.txt'), 'sess-drive');
      expect(resolveFromCwd(tmpDir, 'C:\\Users\\test\\myproject')).toBe('sess-drive');
    });

    it('returns null when breadcrumb content fails the regex', () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-cwd', '-projects-test.txt'), 'has spaces');
      expect(resolveFromCwd(tmpDir, '/projects/test')).toBeNull();
    });
  });

  describe('resolveFromAncestorBreadcrumb()', () => {
    /** Writes a ppid breadcrumb and returns its path. */
    function writeBreadcrumb(pid: number, sessionId: string): string {
      const dir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(dir, { recursive: true });
      const path = resolve(dir, `${pid}.txt`);
      writeFileSync(path, sessionId);
      return path;
    }

    it('returns null for empty or single-element input (nothing above our own ppid)', () => {
      expect(resolveFromAncestorBreadcrumb(tmpDir, [])).toBeNull();
      expect(resolveFromAncestorBreadcrumb(tmpDir, [72995])).toBeNull();
    });

    it('resolves the npx-shaped tree — breadcrumb at the IDE, one level above our ppid', () => {
      // Real Kiro trace: server ppid is the npm exec wrapper (72995); the
      // collector wrote its breadcrumb at Kiro Helper's pid (72451).
      writeBreadcrumb(72451, 'sess-kiro-real');
      const hit = resolveFromAncestorBreadcrumb(tmpDir, [72995, 72451, 72060]);
      expect(hit).toEqual({ sessionId: 'sess-kiro-real', pid: 72451, depth: 1 });
    });

    it('skips index 0 — the direct ppid is resolveFromBreadcrumb()’s job', () => {
      writeBreadcrumb(72995, 'sess-direct-ppid');
      expect(resolveFromAncestorBreadcrumb(tmpDir, [72995, 72451])).toBeNull();
    });

    it('prefers the closest ancestor when several have breadcrumbs', () => {
      writeBreadcrumb(72451, 'sess-closest');
      writeBreadcrumb(72060, 'sess-further-up');
      const hit = resolveFromAncestorBreadcrumb(tmpDir, [72995, 72451, 72060]);
      expect(hit?.sessionId).toBe('sess-closest');
      expect(hit?.depth).toBe(1);
    });

    it('keeps walking past ancestors that have no breadcrumb', () => {
      writeBreadcrumb(72060, 'sess-two-up');
      const hit = resolveFromAncestorBreadcrumb(tmpDir, [72995, 72451, 72060]);
      expect(hit).toEqual({ sessionId: 'sess-two-up', pid: 72060, depth: 2 });
    });

    it('inherits the mtime staleness gate, rejecting a recycled-PID ancestor', () => {
      const path = writeBreadcrumb(72451, 'sess-stale-leftover');
      const oldMs = Date.now() - 60_000;
      utimesSync(path, oldMs / 1000, oldMs / 1000);
      // A process that started after the breadcrumb was written must not trust it.
      expect(resolveFromAncestorBreadcrumb(tmpDir, [72995, 72451], Date.now())).toBeNull();
    });

    it('accepts an ancestor breadcrumb written after the process started', () => {
      writeBreadcrumb(72451, 'sess-fresh');
      const hit = resolveFromAncestorBreadcrumb(tmpDir, [72995, 72451], Date.now() - 60_000);
      expect(hit?.sessionId).toBe('sess-fresh');
    });
  });

  describe('nextDelayMs()', () => {
    it('follows the exp-backoff schedule and saturates at 2s', () => {
      expect(nextDelayMs(0)).toBe(100);
      expect(nextDelayMs(1)).toBe(200);
      expect(nextDelayMs(2)).toBe(500);
      expect(nextDelayMs(3)).toBe(1000);
      expect(nextDelayMs(4)).toBe(2000);
      expect(nextDelayMs(5)).toBe(2000);
      expect(nextDelayMs(100)).toBe(2000);
    });
  });

  describe('resolveSessionId() — fast paths', () => {
    it('returns the CLAUDE_JOB_DIR result immediately when state.json is valid', async () => {
      const jobDir = resolve(tmpDir, 'job');
      mkdirSync(jobDir, { recursive: true });
      writeFileSync(
        resolve(jobDir, 'state.json'),
        JSON.stringify({ linkScanPath: '/whatever/job-uuid.jsonl' }),
      );
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: jobDir,
        ppid: 1,
        storagePath: tmpDir,
      });
      expect(sid).toBe('job-uuid');
    });

    it('returns immediately when the breadcrumb is already present', async () => {
      const ppid = 99887;
      mkdirSync(resolve(tmpDir, 'session-by-ppid'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`), 'sess-immediate');
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid,
        storagePath: tmpDir,
      });
      expect(sid).toBe('sess-immediate');
    });

    it('falls back to the cwd breadcrumb when the ppid breadcrumb never appears (via the poll loop, not trusted at t=0)', async () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(
        resolve(tmpDir, 'session-by-cwd', '-projects-winrepo.txt'),
        'sess-cwd-fallback',
      );
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 424242, // never has a matching breadcrumb
        cwd: '/projects/winrepo',
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-cwd-fallback');
    });

    it('prefers a ppid breadcrumb that appears just after startup over an already-present, possibly-stale cwd breadcrumb', async () => {
      // A cwd breadcrumb left over from an unrelated prior session in the
      // same directory must not win the race just because it already
      // exists at t=0 — a ppid breadcrumb that shows up moments later (the
      // real signal for THIS process) must still be preferred.
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(
        resolve(tmpDir, 'session-by-cwd', '-projects-race.txt'),
        'sess-stale-from-other-session',
      );
      const ppid = 424243;
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });
      setTimeout(() => {
        writeFileSync(resolve(breadcrumbDir, `${ppid}.txt`), 'sess-real-for-this-process');
      }, 10);

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid,
        cwd: '/projects/race',
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-real-for-this-process');
    });

    it('prefers the ppid breadcrumb over the cwd breadcrumb when both are present', async () => {
      const ppid = 111222;
      mkdirSync(resolve(tmpDir, 'session-by-ppid'), { recursive: true });
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`), 'sess-from-ppid');
      writeFileSync(resolve(tmpDir, 'session-by-cwd', '-projects-both.txt'), 'sess-from-cwd');
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid,
        cwd: '/projects/both',
        storagePath: tmpDir,
      });
      expect(sid).toBe('sess-from-ppid');
    });

    it('reports source "jobdir" via onResolutionSource when CLAUDE_JOB_DIR resolves', async () => {
      const jobDir = resolve(tmpDir, 'job-src');
      mkdirSync(jobDir, { recursive: true });
      writeFileSync(
        resolve(jobDir, 'state.json'),
        JSON.stringify({ linkScanPath: '/whatever/job-src-uuid.jsonl' }),
      );
      const onResolutionSource = jest.fn();
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: jobDir,
        ppid: 1,
        storagePath: tmpDir,
        onResolutionSource,
      });
      expect(sid).toBe('job-src-uuid');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'jobdir',
        sessionId: 'job-src-uuid',
      });
    });

    it('reports source "ppid" via onResolutionSource when the ppid breadcrumb resolves immediately', async () => {
      const ppid = 99001;
      mkdirSync(resolve(tmpDir, 'session-by-ppid'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`), 'sess-ppid-source');
      const onResolutionSource = jest.fn();
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid,
        storagePath: tmpDir,
        onResolutionSource,
      });
      expect(sid).toBe('sess-ppid-source');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'ppid',
        sessionId: 'sess-ppid-source',
      });
    });

    it('reports source "cwd" via onResolutionSource when only the cwd fallback resolves', async () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(
        resolve(tmpDir, 'session-by-cwd', '-projects-cwd-source.txt'),
        'sess-cwd-source',
      );
      const onResolutionSource = jest.fn();
      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 424243, // never has a matching breadcrumb
        cwd: '/projects/cwd-source',
        storagePath: tmpDir,
        onResolutionSource,
      });
      expect(sid).toBe('sess-cwd-source');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'cwd',
        sessionId: 'sess-cwd-source',
      });
    });
  });

  describe('resolveSessionId() — ancestor ppid fallback', () => {
    /** Writes a ppid breadcrumb. */
    function writeBreadcrumb(pid: number, sessionId: string): void {
      const dir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, `${pid}.txt`), sessionId);
    }

    it('resolves via an ancestor and reports source "ppid-ancestor"', async () => {
      // Our own ppid (88101) has no breadcrumb — the npx wrapper case.
      writeBreadcrumb(88102, 'sess-via-ancestor');
      const onResolutionSource = jest.fn();

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 88101,
        ancestorPids: [88101, 88102, 88103],
        storagePath: tmpDir,
        suppressWarn: true,
        onResolutionSource,
      });

      expect(sid).toBe('sess-via-ancestor');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'ppid-ancestor',
        sessionId: 'sess-via-ancestor',
        depth: 1,
      });
    });

    it('prefers the direct ppid over an ancestor when both have breadcrumbs', async () => {
      writeBreadcrumb(88201, 'sess-direct');
      writeBreadcrumb(88202, 'sess-ancestor');
      const onResolutionSource = jest.fn();

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 88201,
        ancestorPids: [88201, 88202],
        storagePath: tmpDir,
        suppressWarn: true,
        onResolutionSource,
      });

      expect(sid).toBe('sess-direct');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'ppid',
        sessionId: 'sess-direct',
      });
    });

    it('prefers an ancestor over the collision-prone cwd breadcrumb', async () => {
      writeBreadcrumb(88302, 'sess-ancestor-wins');
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-cwd', '-projects-shared.txt'), 'sess-cwd-loses');
      const onResolutionSource = jest.fn();

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 88301,
        ancestorPids: [88301, 88302],
        cwd: '/projects/shared',
        storagePath: tmpDir,
        suppressWarn: true,
        onResolutionSource,
      });

      expect(sid).toBe('sess-ancestor-wins');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'ppid-ancestor',
        sessionId: 'sess-ancestor-wins',
        depth: 1,
      });
    });

    it('still falls back to cwd when no ancestor has a breadcrumb', async () => {
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'session-by-cwd', '-projects-fallback.txt'), 'sess-cwd-used');
      const onResolutionSource = jest.fn();

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 88401,
        ancestorPids: [88401, 88402, 88403],
        cwd: '/projects/fallback',
        storagePath: tmpDir,
        suppressWarn: true,
        onResolutionSource,
      });

      expect(sid).toBe('sess-cwd-used');
      expect(onResolutionSource).toHaveBeenCalledWith({
        source: 'cwd',
        sessionId: 'sess-cwd-used',
      });
    });

    it('resolves once an ancestor breadcrumb appears mid-poll', async () => {
      setTimeout(() => {
        writeBreadcrumb(88502, 'sess-ancestor-late');
      }, 150);

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 88501,
        ancestorPids: [88501, 88502],
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-ancestor-late');
    });
  });

  describe('resolveSessionId() — polling', () => {
    it('resolves once the breadcrumb appears', async () => {
      const ppid = 77665;
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });

      // Schedule the breadcrumb to appear after the first poll tick (~100ms).
      setTimeout(() => {
        writeFileSync(resolve(breadcrumbDir, `${ppid}.txt`), 'sess-async');
      }, 150);

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid,
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-async');
    });

    it('aborts via signal', async () => {
      const ppid = 55443;
      const ac = new AbortController();
      // Abort before any breadcrumb exists.
      setTimeout(() => ac.abort(), 50);
      await expect(
        resolveSessionId({
          writers: ['claude-code'],
          claudeJobDir: null,
          ppid,
          storagePath: tmpDir,
          suppressWarn: true,
          signal: ac.signal,
        }),
      ).rejects.toThrow(/aborted/);
    });

    it('resolves via the cwd fallback once it appears, when the ppid breadcrumb never does (native-Windows Git-Bash-interposition scenario)', async () => {
      const breadcrumbCwdDir = resolve(tmpDir, 'session-by-cwd');
      mkdirSync(breadcrumbCwdDir, { recursive: true });

      // The ppid the resolver looks for (the MCP's own process.ppid, i.e.
      // claude.exe's pid) never gets a breadcrumb — only a transient,
      // unrelated interposed-shell pid would have one, which this resolver
      // call never sees. The cwd breadcrumb appears after a delay instead,
      // exactly like the real collector writing it on the next hook fire.
      setTimeout(() => {
        writeFileSync(resolve(breadcrumbCwdDir, '-projects-native-win.txt'), 'sess-win-regression');
      }, 150);

      const sid = await resolveSessionId({
        writers: ['claude-code'],
        claudeJobDir: null,
        ppid: 333444, // never resolves
        cwd: '/projects/native-win',
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-win-regression');
    });
  });

  describe('watchPpidBreadcrumb()', () => {
    it('resolves once a ppid breadcrumb appears', async () => {
      const ppid = 88001;
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });

      setTimeout(() => {
        writeFileSync(resolve(breadcrumbDir, `${ppid}.txt`), 'sess-ppid-correction');
      }, 150);

      const sid = await watchPpidBreadcrumb({
        writers: ['claude-code'],
        ppid,
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-ppid-correction');
    });

    it('never resolves via a cwd breadcrumb, even if one appears first', async () => {
      const ppid = 88002;
      mkdirSync(resolve(tmpDir, 'session-by-cwd'), { recursive: true });
      writeFileSync(
        resolve(tmpDir, 'session-by-cwd', '-projects-watch-cwd.txt'),
        'sess-cwd-should-be-ignored',
      );

      const ppidBreadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(ppidBreadcrumbDir, { recursive: true });
      setTimeout(() => {
        writeFileSync(resolve(ppidBreadcrumbDir, `${ppid}.txt`), 'sess-ppid-wins');
      }, 150);

      const sid = await watchPpidBreadcrumb({
        writers: ['claude-code'],
        ppid,
        cwd: '/projects/watch-cwd',
        storagePath: tmpDir,
        suppressWarn: true,
      });
      expect(sid).toBe('sess-ppid-wins');
    });

    describe('with includeParentOfPpid', () => {
      const npmExec = 'npm exec @newrelic/preflight --stdio';
      const breadcrumbDir = (): string => resolve(tmpDir, 'session-by-ppid');
      const writeBreadcrumb = (pid: number, sessionId: string): void => {
        mkdirSync(breadcrumbDir(), { recursive: true });
        writeFileSync(resolve(breadcrumbDir(), `${pid}.txt`), sessionId);
      };

      /** Fakes `ps -o ppid=,args= -p <ppid>`, counting calls. */
      function psRow(parentPid: number, command: string): { fn: ExecFileSyncFn; calls: number } {
        const state = { calls: 0, fn: (() => '') as ExecFileSyncFn };
        state.fn = () => {
          state.calls++;
          return `${parentPid} ${command}\n`;
        };
        return state;
      }

      async function watchUntil(
        abortAfterMs: number,
        options: {
          readonly ppid: number;
          readonly staleId: string;
          readonly execFileSync: ExecFileSyncFn;
          readonly platform?: NodeJS.Platform;
          /** Times (ms after the watch starts) at which staleId activity is reported. */
          readonly staleIdActivityAtMs?: readonly number[];
          readonly onParentLevelConfirmed?: () => void;
        },
      ): Promise<string | 'aborted'> {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), abortAfterMs);
        let onActivity: (() => void) | undefined;
        const activityTimers = (options.staleIdActivityAtMs ?? []).map((ms) =>
          setTimeout(() => onActivity?.(), ms),
        );
        try {
          return await watchPpidBreadcrumb({
            writers: ['claude-code'],
            ppid: options.ppid,
            storagePath: tmpDir,
            includeParentOfPpid: true,
            staleId: options.staleId,
            ...(options.onParentLevelConfirmed
              ? { onParentLevelConfirmed: options.onParentLevelConfirmed }
              : {}),
            subscribeToStaleIdActivity: (listener) => {
              onActivity = listener;
            },
            ancestry: {
              platform: options.platform ?? 'darwin',
              execFileSync: options.execFileSync,
            },
            signal: ac.signal,
          });
        } catch (err) {
          if (/aborted/.test(String(err))) return 'aborted';
          throw err;
        } finally {
          clearTimeout(timer);
          activityTimers.forEach(clearTimeout);
        }
      }

      it('is off unless includeParentOfPpid is set', async () => {
        const ppid = 88004;
        const hostPid = 88005;
        writeBreadcrumb(hostPid, 'sess-host');
        const ps = psRow(hostPid, npmExec);
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 400);
        await expect(
          watchPpidBreadcrumb({
            writers: ['claude-code'],
            ppid,
            ancestry: { platform: 'darwin', execFileSync: ps.fn },
            storagePath: tmpDir,
            signal: ac.signal,
          }),
        ).rejects.toThrow(/aborted/);
        expect(ps.calls).toBe(0);
      });

      it('resolves from the npx host breadcrumb one level up (#479)', async () => {
        // npx: our ppid is the `npm exec` wrapper (no breadcrumb); the host that
        // launched it (Copilot CLI here) is where its hooks write theirs.
        const npmExecPid = 88006;
        const hostPid = 88007;
        setTimeout(() => writeBreadcrumb(hostPid, 'sess-copilot'), 150);
        const ps = psRow(hostPid, npmExec);

        const result = await watchUntil(2000, {
          ppid: npmExecPid,
          staleId: 'sess-claude',
          execFileSync: ps.fn,
        });
        expect(result).toBe('sess-copilot');
      });

      it('ignores the parent breadcrumb of an engine its host launched directly', async () => {
        // The Claude Code CLI launched this engine, so its parent is the VS Code
        // extension host. Another host's hooks running as that process's
        // children (Copilot's, say) leave their session's breadcrumb there.
        // It is ownerless and differs from the cwd guess, so only the gate
        // keeps it out.
        const ppid = 88025;
        const extensionHostPid = 88026;
        writeBreadcrumb(extensionHostPid, 'sess-copilot');
        const ps = psRow(extensionHostPid, 'claude');

        const result = await watchUntil(800, {
          ppid,
          staleId: 'sess-claude-a',
          execFileSync: ps.fn,
        });
        expect(result).toBe('aborted');
        // Read once, on the first tick: the answer is kept for the watch's life.
        expect(ps.calls).toBe(1);
      });

      it('still resolves from the direct ppid breadcrumb when ppid is not a wrapper', async () => {
        const ppid = 88027;
        const parentPid = 88028;
        writeBreadcrumb(parentPid, 'sess-copilot');
        setTimeout(() => writeBreadcrumb(ppid, 'sess-claude-b'), 150);

        const result = await watchUntil(2000, {
          ppid,
          staleId: 'sess-claude-a',
          execFileSync: psRow(parentPid, 'claude').fn,
        });
        expect(result).toBe('sess-claude-b');
      });

      it('never looks more than one level above ppid', async () => {
        const ppid = 88008;
        const hostPid = 88009;
        const sharedShellPid = 88010;
        // A shared ancestor (a shell or tmux server) carrying a neighbouring
        // session's id must never be adopted as a correction.
        writeBreadcrumb(sharedShellPid, 'sess-neighbour');

        const result = await watchUntil(400, {
          ppid,
          staleId: 'sess-own',
          execFileSync: psRow(hostPid, npmExec).fn,
        });
        expect(result).toBe('aborted');
      });

      it('still prefers the direct ppid breadcrumb', async () => {
        const ppid = 88011;
        const parentPid = 88012;
        writeBreadcrumb(ppid, 'sess-direct');
        writeBreadcrumb(parentPid, 'sess-parent');

        const result = await watchUntil(2000, {
          ppid,
          staleId: 'sess-cwd-guess',
          execFileSync: psRow(parentPid, npmExec).fn,
        });
        expect(result).toBe('sess-direct');
      });

      it('stops reading the parent level once it names the cwd guess', async () => {
        // The default Claude Code plugin launch: an npx engine whose cwd guess
        // A is right, so the host's slot names A too. A later /clear or
        // /resume rewrites that slot to B. That is the host switching
        // sessions, not a correction of a wrong guess, and adopting B as one
        // would carry A's tool calls into B with only B's cost.
        const npmExecPid = 88013;
        const hostPid = 88014;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        setTimeout(() => writeBreadcrumb(hostPid, 'sess-claude-b'), 350);

        const result = await watchUntil(1500, {
          ppid: npmExecPid,
          staleId: 'sess-claude-a',
          execFileSync: psRow(hostPid, npmExec).fn,
        });
        expect(result).toBe('aborted');
      });

      it('reports the guess confirmed once the parent level names it', async () => {
        const npmExecPid = 88041;
        const hostPid = 88042;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        const onParentLevelConfirmed = jest.fn();

        const result = await watchUntil(1200, {
          ppid: npmExecPid,
          staleId: 'sess-claude-a',
          execFileSync: psRow(hostPid, npmExec).fn,
          onParentLevelConfirmed,
        });
        expect(result).toBe('aborted');
        expect(onParentLevelConfirmed).toHaveBeenCalledTimes(1);
      });

      it('does not report the guess confirmed when the parent level names another session', async () => {
        const npmExecPid = 88043;
        const hostPid = 88044;
        writeBreadcrumb(hostPid, 'sess-copilot');
        const onParentLevelConfirmed = jest.fn();

        const result = await watchUntil(1200, {
          ppid: npmExecPid,
          staleId: 'sess-claude-a',
          execFileSync: psRow(hostPid, npmExec).fn,
          onParentLevelConfirmed,
        });
        expect(result).toBe('sess-copilot');
        expect(onParentLevelConfirmed).not.toHaveBeenCalled();
      });

      it('never resolves the cwd guess from the parent level, only from the direct ppid', async () => {
        // A match at the parent level is not a confirmation, but the watch
        // keeps checking our own ppid's breadcrumb after it.
        const ppid = 88029;
        const hostPid = 88030;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        let ownWritten = false;
        setTimeout(() => {
          writeBreadcrumb(ppid, 'sess-claude-a');
          ownWritten = true;
        }, 350);

        const result = await watchUntil(2000, {
          ppid,
          staleId: 'sess-claude-a',
          execFileSync: psRow(hostPid, npmExec).fn,
        });
        expect(result).toBe('sess-claude-a');
        expect(ownWritten).toBe(true);
      });

      it('skips a parent breadcrumb whose session has a live owning engine', async () => {
        // The cwd guess is right, but the host's slot carries a co-located
        // session's id. That session already has its own engine, so it can't
        // be this one's.
        const npmExecPid = 88015;
        const hostPid = 88016;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        writeFileSync(resolve(tmpDir, 'active-sess-claude-a.pid'), String(process.pid));

        const result = await watchUntil(400, {
          ppid: npmExecPid,
          staleId: 'sess-copilot',
          execFileSync: psRow(hostPid, npmExec).fn,
        });
        expect(result).toBe('aborted');
      });

      it('adopts a parent breadcrumb whose owner heartbeat names a dead process', async () => {
        const npmExecPid = 88017;
        const hostPid = 88018;
        writeBreadcrumb(hostPid, 'sess-copilot');
        writeFileSync(resolve(tmpDir, 'active-sess-copilot.pid'), String(DEAD_PID));

        const result = await watchUntil(2000, {
          ppid: npmExecPid,
          staleId: 'sess-claude-a',
          execFileSync: psRow(hostPid, npmExec).fn,
        });
        expect(result).toBe('sess-copilot');
      });

      /** A live process standing in for another engine, and a way to end it. */
      function startOwner(): { pid: number; exit: () => Promise<void> } {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], {
          stdio: 'ignore',
        });
        const exited = new Promise<void>((done) => child.once('exit', () => done()));
        return {
          pid: child.pid!,
          exit: () => {
            child.kill('SIGKILL');
            return exited;
          },
        };
      }

      it('keeps skipping a parent breadcrumb after its owning engine exits', async () => {
        // The co-located session ending doesn't make its breadcrumb ours.
        const npmExecPid = 88021;
        const hostPid = 88022;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        const owner = startOwner();
        try {
          writeFileSync(resolve(tmpDir, 'active-sess-claude-a.pid'), String(owner.pid));
          setTimeout(() => void owner.exit(), 150);

          const result = await watchUntil(1000, {
            ppid: npmExecPid,
            staleId: 'sess-copilot',
            execFileSync: psRow(hostPid, npmExec).fn,
          });
          expect(result).toBe('aborted');
        } finally {
          await owner.exit();
        }
      });

      it('adopts a parent breadcrumb once its live owner moves to another session', async () => {
        // Another engine guessed our host's session from the cwd, then
        // corrected to its own and released ours while it kept running.
        const npmExecPid = 88025;
        const hostPid = 88026;
        writeBreadcrumb(hostPid, 'sess-own');
        const heartbeat = resolve(tmpDir, 'active-sess-own.pid');
        writeFileSync(heartbeat, String(process.pid));
        setTimeout(() => {
          rmSync(heartbeat);
          writeFileSync(resolve(tmpDir, 'active-sess-its-own.pid'), String(process.pid));
        }, 150);

        const result = await watchUntil(1000, {
          ppid: npmExecPid,
          staleId: 'sess-guess',
          execFileSync: psRow(hostPid, npmExec).fn,
        });
        expect(result).toBe('sess-own');
      });

      it('keeps skipping a parent breadcrumb whose owner shuts down cleanly', async () => {
        // A clean shutdown removes the heartbeat first and exits after its
        // flushes, so the owner is alive without a heartbeat in between.
        const npmExecPid = 88029;
        const hostPid = 88030;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        const heartbeat = resolve(tmpDir, 'active-sess-claude-a.pid');
        const owner = startOwner();
        try {
          writeFileSync(heartbeat, String(owner.pid));
          setTimeout(() => rmSync(heartbeat), 150);
          setTimeout(() => void owner.exit(), 950);

          const result = await watchUntil(2500, {
            ppid: npmExecPid,
            staleId: 'sess-copilot',
            execFileSync: psRow(hostPid, npmExec).fn,
          });
          expect(result).toBe('aborted');
        } finally {
          await owner.exit();
        }
      });

      describe('with debug logs', () => {
        const liveOwnerLogs = (): number =>
          stderrSpy.mock.calls.filter((call: unknown[]) =>
            String(call[0]).includes('its session has a live owner'),
          ).length;

        beforeEach(() => {
          process.env.NEW_RELIC_AI_LOG_LEVEL = 'debug';
          __resetLogLevelCache();
        });

        afterEach(() => {
          delete process.env.NEW_RELIC_AI_LOG_LEVEL;
          __resetLogLevelCache();
        });

        it('logs a live owner once while it keeps holding the parent breadcrumb', async () => {
          const npmExecPid = 88031;
          const hostPid = 88032;
          writeBreadcrumb(hostPid, 'sess-claude-a');
          writeFileSync(resolve(tmpDir, 'active-sess-claude-a.pid'), String(process.pid));

          // Ticks at 100, 300 and 800ms all see the same owner.
          const result = await watchUntil(1000, {
            ppid: npmExecPid,
            staleId: 'sess-copilot',
            execFileSync: psRow(hostPid, npmExec).fn,
          });
          expect(result).toBe('aborted');
          expect(liveOwnerLogs()).toBe(1);
        });

        it('follows the parent breadcrumb to a new live owner and adopts once that one moves on', async () => {
          const npmExecPid = 88033;
          const hostPid = 88034;
          writeBreadcrumb(hostPid, 'sess-own');
          const heartbeat = resolve(tmpDir, 'active-sess-own.pid');
          const first = startOwner();
          const second = startOwner();
          try {
            writeFileSync(heartbeat, String(first.pid));
            // The 100ms tick sees the first owner and the 300ms tick the
            // second. The first exits, which must not mark the session a
            // neighbour's, and the second moves on before the 1800ms tick.
            setTimeout(() => writeFileSync(heartbeat, String(second.pid)), 150);
            setTimeout(() => void first.exit(), 400);
            setTimeout(() => {
              rmSync(heartbeat);
              writeFileSync(resolve(tmpDir, 'active-sess-its-own.pid'), String(second.pid));
            }, 1000);

            const result = await watchUntil(2500, {
              ppid: npmExecPid,
              staleId: 'sess-guess',
              execFileSync: psRow(hostPid, npmExec).fn,
            });
            expect(result).toBe('sess-own');
            expect(liveOwnerLogs()).toBe(2);
          } finally {
            await Promise.all([first.exit(), second.exit()]);
          }
        });
      });

      it('keeps skipping a parent breadcrumb whose owner exited, even after a later owner moves on', async () => {
        const npmExecPid = 88027;
        const hostPid = 88028;
        writeBreadcrumb(hostPid, 'sess-claude-a');
        const heartbeat = resolve(tmpDir, 'active-sess-claude-a.pid');
        const owner = startOwner();
        try {
          writeFileSync(heartbeat, String(owner.pid));
          setTimeout(() => void owner.exit(), 150);
          // A later engine takes the session at 600ms, after the 300ms tick
          // saw the first owner gone, and moves on before the 1800ms tick.
          setTimeout(() => writeFileSync(heartbeat, String(process.pid)), 600);
          setTimeout(() => {
            rmSync(heartbeat);
            writeFileSync(resolve(tmpDir, 'active-sess-its-own.pid'), String(process.pid));
          }, 1000);

          const result = await watchUntil(2500, {
            ppid: npmExecPid,
            staleId: 'sess-copilot',
            execFileSync: psRow(hostPid, npmExec).fn,
          });
          expect(result).toBe('aborted');
        } finally {
          await owner.exit();
        }
      });

      it('never consults the parent level on Linux or Windows', async () => {
        // Linux collectors write breadcrumbs at their ancestors too, so the
        // parent slot is routinely shared; an ownerless neighbour there would
        // otherwise pass every other check. Windows has no `ps`.
        const npmExecPid = 88023;
        const hostPid = 88024;
        writeBreadcrumb(hostPid, 'sess-hooks-only-neighbour');
        for (const platform of ['linux', 'win32'] as const) {
          const ps = psRow(hostPid, npmExec);
          const result = await watchUntil(400, {
            ppid: npmExecPid,
            staleId: 'sess-own',
            execFileSync: ps.fn,
            platform,
          });
          expect(result).toBe('aborted');
          expect(ps.calls).toBe(0);
        }
      });

      describe('with staleId activity reported', () => {
        // Ticks land at ~100, 300, 800, 1800 and 3800ms.
        const npmExecPid = 88031;
        const hostPid = 88032;

        /** `ps` fails on its first call only, like a one-off timeout under load. */
        const psFailingOnce = (): { fn: ExecFileSyncFn; calls: number } => {
          const state = { calls: 0, fn: (() => '') as ExecFileSyncFn };
          state.fn = () => {
            state.calls++;
            if (state.calls === 1) throw new Error('spawnSync ps ETIMEDOUT');
            return `${hostPid} ${npmExec}\n`;
          };
          return state;
        };

        it('stops reading the parent level once activity is drained while it names the guess', async () => {
          // The host's hook writes its slot before appending the event the
          // caller drains, so the slot named A when that activity arrived. No
          // tick read it: all of A's activity and the /clear rewriting the
          // slot to B fell between the 800ms and 1800ms ticks.
          setTimeout(() => writeBreadcrumb(hostPid, 'sess-claude-a'), 1000);
          setTimeout(() => writeBreadcrumb(hostPid, 'sess-claude-b'), 1200);

          const result = await watchUntil(2600, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: psRow(hostPid, npmExec).fn,
            staleIdActivityAtMs: [1100],
          });
          expect(result).toBe('aborted');
        });

        it('reports the guess confirmed when activity is drained while the slot names it', async () => {
          setTimeout(() => writeBreadcrumb(hostPid, 'sess-claude-a'), 1000);

          const onParentLevelConfirmed = jest.fn();
          const result = await watchUntil(1500, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: psRow(hostPid, npmExec).fn,
            staleIdActivityAtMs: [1100],
            onParentLevelConfirmed,
          });
          expect(result).toBe('aborted');
          expect(onParentLevelConfirmed).toHaveBeenCalledTimes(1);
        });

        it('still corrects from the parent level while the guessed session stays active (#479)', async () => {
          // The wrongly guessed Claude Code session stays active: its events
          // drain under staleId before the first lookup, before our host's
          // slot exists, and after the slot names the Copilot session.
          setTimeout(() => writeBreadcrumb(hostPid, 'sess-copilot'), 1000);

          const result = await watchUntil(2600, {
            ppid: npmExecPid,
            staleId: 'sess-claude',
            execFileSync: psRow(hostPid, npmExec).fn,
            staleIdActivityAtMs: [50, 500, 900, 1100],
          });
          expect(result).toBe('sess-copilot');
        });

        it('stops reading the parent level after activity while the lookup is failing', async () => {
          // With no parent pid cached the slot can't be read, so this activity
          // could be ours under a slot that has since moved to B.
          writeBreadcrumb(hostPid, 'sess-claude-b');

          const result = await watchUntil(1000, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: psFailingOnce().fn,
            staleIdActivityAtMs: [200],
          });
          expect(result).toBe('aborted');
        });

        it('stops reading the parent level when the lookup after unchecked activity fails', async () => {
          writeBreadcrumb(hostPid, 'sess-claude-b');

          const result = await watchUntil(1000, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: psFailingOnce().fn,
            staleIdActivityAtMs: [50],
          });
          expect(result).toBe('aborted');
        });

        it('still confirms the guess from the direct ppid after activity latched the parent level', async () => {
          setTimeout(() => writeBreadcrumb(hostPid, 'sess-claude-a'), 1000);
          setTimeout(() => writeBreadcrumb(hostPid, 'sess-claude-b'), 1200);
          setTimeout(() => writeBreadcrumb(npmExecPid, 'sess-claude-a'), 1300);

          const result = await watchUntil(2600, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: psRow(hostPid, npmExec).fn,
            staleIdActivityAtMs: [1100],
          });
          expect(result).toBe('sess-claude-a');
        });

        it('still confirms the guess from the direct ppid after unchecked activity', async () => {
          writeBreadcrumb(hostPid, 'sess-claude-b');
          setTimeout(() => writeBreadcrumb(npmExecPid, 'sess-claude-a'), 400);

          const result = await watchUntil(1500, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: psFailingOnce().fn,
            staleIdActivityAtMs: [200],
          });
          expect(result).toBe('sess-claude-a');
        });
      });

      describe('reading the ppid command line', () => {
        const npmExecPid = 88019;
        const hostPid = 88020;

        it('retries a lookup whose ps call failed instead of caching the failure', async () => {
          // macOS, npx-launched Copilot engine on a saturated machine: the first
          // `ps` times out. A later tick must still reach the host's breadcrumb.
          writeBreadcrumb(hostPid, 'sess-copilot');
          let calls = 0;
          const result = await watchUntil(1500, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: () => {
              calls++;
              if (calls === 1) throw new Error('spawnSync ps ETIMEDOUT');
              return `${hostPid} ${npmExec}\n`;
            },
          });
          expect(result).toBe('sess-copilot');
          expect(calls).toBe(2);
        });

        it('spaces out retries of a lookup that keeps failing', async () => {
          // Ticks land at ~100, 300 and 800ms; lookups run on ticks 1 and 2 only.
          let calls = 0;
          const result = await watchUntil(1300, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: () => {
              calls++;
              throw new Error('spawnSync ps ETIMEDOUT');
            },
          });
          expect(result).toBe('aborted');
          expect(calls).toBe(2);
        });

        it('looks up once when the lookup succeeds', async () => {
          const ps = psRow(hostPid, npmExec);
          const result = await watchUntil(1300, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: ps.fn,
          });
          expect(result).toBe('aborted');
          expect(ps.calls).toBe(1);
        });

        it('looks up once when the wrapper is a child of launchd', async () => {
          // ppid's parent is PID 1, so there is no parent level to watch.
          writeBreadcrumb(1, 'sess-launchd');
          const ps = psRow(1, npmExec);
          const result = await watchUntil(1300, {
            ppid: npmExecPid,
            staleId: 'sess-claude-a',
            execFileSync: ps.fn,
          });
          expect(result).toBe('aborted');
          expect(ps.calls).toBe(1);
        });
      });
    });

    it('aborts via signal', async () => {
      const ppid = 88003;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await expect(
        watchPpidBreadcrumb({
          writers: ['claude-code'],
          ppid,
          storagePath: tmpDir,
          suppressWarn: true,
          signal: ac.signal,
        }),
      ).rejects.toThrow(/aborted/);
    });
  });

  describe('watchCwdBreadcrumbForCorrection()', () => {
    it('resolves once the cwd breadcrumb points at a different, buffer-confirmed session', async () => {
      const cwdDir = resolve(tmpDir, 'session-by-cwd');
      mkdirSync(cwdDir, { recursive: true });
      writeFileSync(resolve(cwdDir, '-projects-win686.txt'), 'stale-short-lived-id');

      // Real session appears a bit later, as the collector overwrites the
      // cwd breadcrumb — plus its buffer, the positive-evidence signal this
      // function requires before trusting the new value.
      setTimeout(() => {
        writeFileSync(resolve(cwdDir, '-projects-win686.txt'), 'real-session-id');
        writeFileSync(resolve(tmpDir, 'buffer-real-session-id.jsonl'), '{"hook_event_name":"x"}\n');
      }, 150);

      const sid = await watchCwdBreadcrumbForCorrection({
        writers: ['claude-code'],
        staleId: 'stale-short-lived-id',
        cwd: '/projects/win686',
        storagePath: tmpDir,
      });
      expect(sid).toBe('real-session-id');
    });

    it('keeps polling when the cwd breadcrumb changes but the candidate has no buffer yet (unconfirmed)', async () => {
      const cwdDir = resolve(tmpDir, 'session-by-cwd');
      mkdirSync(cwdDir, { recursive: true });
      writeFileSync(resolve(cwdDir, '-projects-unconfirmed.txt'), 'stale-id');

      // A different id appears in the breadcrumb, but its buffer file never
      // shows up (e.g. a stale leftover from an unrelated session that never
      // ran here) — must not be adopted.
      setTimeout(() => {
        writeFileSync(resolve(cwdDir, '-projects-unconfirmed.txt'), 'unconfirmed-candidate');
      }, 100);

      const ac = new AbortController();
      const watch = watchCwdBreadcrumbForCorrection({
        writers: ['claude-code'],
        staleId: 'stale-id',
        cwd: '/projects/unconfirmed',
        storagePath: tmpDir,
        signal: ac.signal,
      });
      // Give the candidate several poll ticks to be (wrongly) accepted, then
      // abort and confirm it never resolved.
      setTimeout(() => ac.abort(), 500);
      await expect(watch).rejects.toThrow(/aborted/);
    });

    it('ignores a breadcrumb that still matches staleId', async () => {
      const cwdDir = resolve(tmpDir, 'session-by-cwd');
      mkdirSync(cwdDir, { recursive: true });
      writeFileSync(resolve(cwdDir, '-projects-samevalue.txt'), 'same-id');
      writeFileSync(resolve(tmpDir, 'buffer-same-id.jsonl'), '{"hook_event_name":"x"}\n');

      const ac = new AbortController();
      const watch = watchCwdBreadcrumbForCorrection({
        writers: ['claude-code'],
        staleId: 'same-id',
        cwd: '/projects/samevalue',
        storagePath: tmpDir,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 300);
      await expect(watch).rejects.toThrow(/aborted/);
    });

    it('aborts via signal', async () => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await expect(
        watchCwdBreadcrumbForCorrection({
          writers: ['claude-code'],
          staleId: 'whatever',
          cwd: '/projects/abort-test',
          storagePath: tmpDir,
          signal: ac.signal,
        }),
      ).rejects.toThrow(/aborted/);
    });
  });
});

describe('isSyntheticSessionId', () => {
  it('returns true for local- prefix', () => {
    expect(isSyntheticSessionId('local-1234567890')).toBe(true);
  });

  it('returns true for proxy- prefix', () => {
    expect(isSyntheticSessionId('proxy-1234567890')).toBe(true);
  });

  it('returns false for a real session ID', () => {
    expect(isSyntheticSessionId('abc-123-real-session')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isSyntheticSessionId('')).toBe(false);
  });

  it('returns false for null', () => {
    expect(isSyntheticSessionId(null)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(isSyntheticSessionId(undefined)).toBe(false);
  });
});

describe('isUnscopedAggregatorSessionId', () => {
  it('returns true for local- prefix', () => {
    // A --local process's SubagentWatcher runs unscoped (parentSessionId:
    // undefined) — it may have parsed transcripts belonging to other real
    // sessions, so its own live cost is not exclusively-its-own.
    expect(isUnscopedAggregatorSessionId('local-1234567890')).toBe(true);
  });

  it('returns true for proxy- prefix', () => {
    expect(isUnscopedAggregatorSessionId('proxy-1234567890')).toBe(true);
  });

  it('returns false for pending- prefix', () => {
    // A pending-<ts> id is still exactly one real --stdio session mid-
    // resolution — its live cost genuinely is exclusively its own, so it
    // must NOT be treated the same as an unscoped aggregator.
    expect(isUnscopedAggregatorSessionId('pending-1234567890')).toBe(false);
  });

  it('returns false for a real session ID', () => {
    expect(isUnscopedAggregatorSessionId('abc-123-real-session')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isUnscopedAggregatorSessionId('')).toBe(false);
  });

  it('returns false for null', () => {
    expect(isUnscopedAggregatorSessionId(null)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(isUnscopedAggregatorSessionId(undefined)).toBe(false);
  });
});

describe('sanitizeCwdForFilename', () => {
  it('replaces backslash, forward slash, and colon with "-"', () => {
    expect(sanitizeCwdForFilename('/Users/dev/projects/app')).toBe('-Users-dev-projects-app');
    expect(sanitizeCwdForFilename('C:\\Users\\dev\\app')).toBe('C--Users-dev-app');
  });
});

describe('readJobState', () => {
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let jobDir: string;

  beforeEach(() => {
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jobDir = resolve(tmpdir(), `nr-jobstate-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(jobDir, { recursive: true });
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    if (existsSync(jobDir)) rmSync(jobDir, { recursive: true, force: true });
  });

  it('returns null when the dir is null/undefined/empty or state.json is missing', () => {
    expect(readJobState(null)).toBeNull();
    expect(readJobState(undefined)).toBeNull();
    expect(readJobState('')).toBeNull();
    expect(readJobState(jobDir)).toBeNull();
  });

  it('returns null when state.json is invalid JSON', () => {
    writeFileSync(resolve(jobDir, 'state.json'), 'not json');
    expect(readJobState(jobDir)).toBeNull();
  });

  it('reads name, nameSource, and an explicit sessionId, gating intent behind recordContent', () => {
    writeFileSync(
      resolve(jobDir, 'state.json'),
      JSON.stringify({
        sessionId: 'abc-123-def',
        name: 'refactor auth flow',
        nameSource: 'user',
        intent: 'please refactor the auth flow',
        linkScanPath: '/somewhere/other-uuid.jsonl',
      }),
    );
    // Default (no recordContent) and recordContent:false both keep the
    // sensitive intent null; only recordContent:true surfaces it.
    expect(readJobState(jobDir)).toEqual({
      sessionId: 'abc-123-def',
      name: 'refactor auth flow',
      nameSource: 'user',
      intent: null,
    });
    expect(readJobState(jobDir, { recordContent: false })).toEqual({
      sessionId: 'abc-123-def',
      name: 'refactor auth flow',
      nameSource: 'user',
      intent: null,
    });
    expect(readJobState(jobDir, { recordContent: true })).toEqual({
      sessionId: 'abc-123-def',
      name: 'refactor auth flow',
      nameSource: 'user',
      intent: 'please refactor the auth flow',
    });
  });

  it('falls back to the linkScanPath UUID when no explicit sessionId field', () => {
    writeFileSync(
      resolve(jobDir, 'state.json'),
      JSON.stringify({ name: 'x', nameSource: 'auto', linkScanPath: '/dir/link-uuid.jsonl' }),
    );
    expect(readJobState(jobDir)?.sessionId).toBe('link-uuid');
  });

  it('normalizes an invalid nameSource, empty name, and empty intent to null', () => {
    writeFileSync(
      resolve(jobDir, 'state.json'),
      JSON.stringify({ sessionId: 'sess-1', name: '', nameSource: 'bogus', intent: '' }),
    );
    // recordContent:true so the empty-string intent is normalized to null by
    // the length check, not merely suppressed by the recordContent gate.
    expect(readJobState(jobDir, { recordContent: true })).toEqual({
      sessionId: 'sess-1',
      name: null,
      nameSource: null,
      intent: null,
    });
  });
});

describe('findLastAiTitleInText', () => {
  it('returns the LAST ai-title when several are present', () => {
    const text = [
      '{"type":"user","text":"hi"}',
      '{"type":"ai-title","aiTitle":"first guess"}',
      '{"type":"assistant","text":"work"}',
      '{"type":"ai-title","aiTitle":"refined title"}',
      '',
    ].join('\n');
    expect(findLastAiTitleInText(text, true)).toBe('refined title');
  });

  it('ignores non-ai-title records (e.g. agent-name)', () => {
    const text = [
      '{"type":"ai-title","aiTitle":"the title"}',
      '{"type":"agent-name","agentName":"explorer"}',
      '',
    ].join('\n');
    expect(findLastAiTitleInText(text, true)).toBe('the title');
  });

  it('skips malformed JSON lines', () => {
    const text = ['{"type":"ai-title","aiTitle":"good"}', 'this is not json', ''].join('\n');
    expect(findLastAiTitleInText(text, true)).toBe('good');
  });

  it('skips the partial leading fragment when firstFragmentComplete is false', () => {
    // The leading fragment is a truncated ai-title whose start is unread; it
    // must be ignored, yielding null (no complete ai-title follows it).
    const text = 'e":"ai-title","aiTitle":"truncated"}\n{"type":"user","text":"hi"}\n';
    expect(findLastAiTitleInText(text, false)).toBeNull();
  });

  it('returns null when no ai-title is present', () => {
    expect(findLastAiTitleInText('{"type":"user","text":"hi"}\n', true)).toBeNull();
  });
});

describe('readTranscriptTitle', () => {
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let projectsDir: string;
  // Deliberately contains a dot (a worktree/hidden dir) so the slug below
  // exercises the dot-replacement that the OLD cwd-derived path missed.
  const cwd = '/Users/dev/projects/.worktrees/preflight';
  const sessionId = 'sess-transcript-1';

  // Build the fixture under a Claude-Code-style slug that REPLACES dots (which
  // our breadcrumb sanitizer does not) — the transcript is located by matching
  // <sessionId>.jsonl across slugs, so the exact slug must not matter.
  const slug = cwd.replace(/[\\/:.]/g, '-');
  const writeTranscript = (content: string): void => {
    const dir = resolve(projectsDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `${sessionId}.jsonl`), content);
  };

  beforeEach(() => {
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    projectsDir = resolve(
      tmpdir(),
      `nr-transcript-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(projectsDir, { recursive: true });
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    if (existsSync(projectsDir)) rmSync(projectsDir, { recursive: true, force: true });
  });

  it('returns null when the transcript file is missing', () => {
    expect(readTranscriptTitle({ projectsDir, sessionId })).toBeNull();
  });

  it('returns null for an invalid sessionId (never builds a path)', () => {
    expect(readTranscriptTitle({ projectsDir, sessionId: 'has spaces' })).toBeNull();
  });

  it('returns the last ai-title, locating the transcript by sessionId under a dot-replacing slug', () => {
    writeTranscript(
      [
        '{"type":"ai-title","aiTitle":"first title","sessionId":"sess-transcript-1"}',
        '{"type":"assistant","message":{"content":[]}}',
        '{"type":"ai-title","aiTitle":"session naming logic","sessionId":"sess-transcript-1"}',
        '{"type":"agent-name","agentName":"explorer","sessionId":"sess-transcript-1"}',
        '',
      ].join('\n'),
    );
    expect(readTranscriptTitle({ projectsDir, sessionId })).toBe('session naming logic');
  });

  it('finds the last ai-title even when it sits many chunks back from EOF', () => {
    // Put the ai-title near the top, then >200KB of filler after it so the
    // reverse chunk scan (64KB chunks) must cross several boundaries to reach
    // it — exercises the partial-line carry between chunks.
    const filler = `${'{"type":"assistant","message":{"content":[]}}'}\n`.repeat(5000);
    writeTranscript(`{"type":"ai-title","aiTitle":"deep title"}\n${filler}`);
    expect(readTranscriptTitle({ projectsDir, sessionId })).toBe('deep title');
  });

  it('returns null when the only ai-title is beyond the bounded scan window', () => {
    // ai-title at the very start, followed by >1MB of filler (past
    // TRANSCRIPT_TITLE_MAX_SCAN_BYTES) — the bounded scan stops before reaching it.
    const filler = `${'{"type":"assistant","message":{"content":[]}}'}\n`.repeat(30_000);
    writeTranscript(`{"type":"ai-title","aiTitle":"too far back"}\n${filler}`);
    expect(readTranscriptTitle({ projectsDir, sessionId })).toBeNull();
  });

  it('redacts the returned title', () => {
    const raw = 'debugging AKIAIOSFODNN7EXAMPLE key';
    writeTranscript(`{"type":"ai-title","aiTitle":${JSON.stringify(raw)}}\n`);
    // The reader must apply redactSensitive on the way out — assert against it
    // directly so the test tracks whatever DEFAULT_REDACTION_PATTERNS match.
    expect(readTranscriptTitle({ projectsDir, sessionId })).toBe(redactSensitive(raw));
  });
});

describe('resolveSessionName', () => {
  it('returns null when nothing is usable', () => {
    expect(resolveSessionName({})).toBeNull();
    expect(resolveSessionName({ jobState: null, transcriptTitle: null, cwd: null })).toBeNull();
  });

  it('1: a user-authored job-state name wins over everything', () => {
    expect(
      resolveSessionName({
        jobState: { sessionId: 's', name: 'human name', nameSource: 'user', intent: null },
        transcriptTitle: 'ai title',
        cwd: '/Users/dev/projects/app',
      }),
    ).toEqual({ name: 'human name', source: 'user' });
  });

  it('2: the transcript ai-title wins over an auto job-state name and cwd', () => {
    expect(
      resolveSessionName({
        jobState: { sessionId: 's', name: 'auto name', nameSource: 'auto', intent: null },
        transcriptTitle: 'ai title',
        cwd: '/Users/dev/projects/app',
      }),
    ).toEqual({ name: 'ai title', source: 'ai-title' });
  });

  it('3: an auto job-state name wins over cwd when there is no user name or ai-title', () => {
    expect(
      resolveSessionName({
        jobState: { sessionId: 's', name: 'auto name', nameSource: 'auto', intent: null },
        transcriptTitle: null,
        cwd: '/Users/dev/projects/app',
      }),
    ).toEqual({ name: 'auto name', source: 'auto' });
  });

  it('4: falls back to the cwd basename', () => {
    expect(resolveSessionName({ cwd: '/Users/dev/projects/my-app' })).toEqual({
      name: 'my-app',
      source: 'cwd',
    });
  });

  it('4: a degenerate cwd basename falls through to null (streaming fallback can do better)', () => {
    expect(resolveSessionName({ cwd: '/tmp' })).toBeNull();
    expect(resolveSessionName({ cwd: '/var' })).toBeNull();
  });

  it('4: the degenerate-cwd guard is case-insensitive', () => {
    // Exercises the DEGENERATE_NAMES.has(base.toLowerCase()) lowering branch.
    expect(resolveSessionName({ cwd: '/TMP' })).toBeNull();
    expect(resolveSessionName({ cwd: '/Users/dev/VAR' })).toBeNull();
  });

  it('1: a user nameSource with an empty name falls through to the next tier', () => {
    // nameSource is 'user' but name is empty → tier 1 must not fire; the
    // transcript ai-title should win instead.
    expect(
      resolveSessionName({
        jobState: { sessionId: 's', name: '', nameSource: 'user', intent: null },
        transcriptTitle: 'ai title',
        cwd: '/Users/dev/projects/app',
      }),
    ).toEqual({ name: 'ai title', source: 'ai-title' });
  });

  it('does not use a job-state name whose nameSource is null', () => {
    // name present but nameSource unknown/null → skip to next tier (cwd here).
    expect(
      resolveSessionName({
        jobState: { sessionId: 's', name: 'unlabeled', nameSource: null, intent: null },
        cwd: '/Users/dev/projects/app',
      }),
    ).toEqual({ name: 'app', source: 'cwd' });
  });
});

describe('sessionNameSourceRank', () => {
  it('ranks sources most-trusted-first, mirroring resolveSessionName precedence', () => {
    expect(sessionNameSourceRank('user')).toBe(0);
    expect(sessionNameSourceRank('ai-title')).toBe(1);
    expect(sessionNameSourceRank('auto')).toBe(2);
    expect(sessionNameSourceRank('cwd')).toBe(3);
    // Strictly ordered: user < ai-title < auto < cwd.
    expect(sessionNameSourceRank('user')).toBeLessThan(sessionNameSourceRank('ai-title'));
    expect(sessionNameSourceRank('ai-title')).toBeLessThan(sessionNameSourceRank('auto'));
    expect(sessionNameSourceRank('auto')).toBeLessThan(sessionNameSourceRank('cwd'));
  });
});

describe('shouldReplaceSessionName', () => {
  it('always accepts when the session is not yet named (current === null)', () => {
    expect(shouldReplaceSessionName(null, 'cwd')).toBe(true);
    expect(shouldReplaceSessionName(null, 'user')).toBe(true);
  });

  it('accepts an upgrade to a more-trusted source', () => {
    expect(shouldReplaceSessionName('cwd', 'auto')).toBe(true);
    expect(shouldReplaceSessionName('auto', 'ai-title')).toBe(true);
    expect(shouldReplaceSessionName('ai-title', 'user')).toBe(true);
    // And the full jump end-to-end.
    expect(shouldReplaceSessionName('cwd', 'user')).toBe(true);
  });

  it('accepts a refresh at the same source (equal rank)', () => {
    expect(shouldReplaceSessionName('ai-title', 'ai-title')).toBe(true);
    expect(shouldReplaceSessionName('user', 'user')).toBe(true);
    expect(shouldReplaceSessionName('cwd', 'cwd')).toBe(true);
  });

  it('refuses a downgrade to a less-trusted source', () => {
    // The load-bearing invariant: a user name is never demoted.
    expect(shouldReplaceSessionName('user', 'ai-title')).toBe(false);
    expect(shouldReplaceSessionName('user', 'auto')).toBe(false);
    expect(shouldReplaceSessionName('user', 'cwd')).toBe(false);
    expect(shouldReplaceSessionName('ai-title', 'auto')).toBe(false);
    expect(shouldReplaceSessionName('ai-title', 'cwd')).toBe(false);
    expect(shouldReplaceSessionName('auto', 'cwd')).toBe(false);
  });
});

describe('breadcrumbs filed by writer', () => {
  const CLAUDE = ['claude-code'];
  const KIRO = ['kiro'];

  function writeCrumb(writer: string | null, kind: 'ppid' | 'cwd', key: string, sid: string) {
    const root = writer === null ? tmpDir : resolve(tmpDir, 'breadcrumbs', writer);
    const dir = resolve(root, kind === 'ppid' ? 'session-by-ppid' : 'session-by-cwd');
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `${key}.txt`), sid);
    return resolve(dir, `${key}.txt`);
  }

  function writeClaudeSession(): string {
    const jobDir = resolve(tmpDir, 'job');
    mkdirSync(jobDir);
    writeFileSync(
      resolve(jobDir, 'state.json'),
      JSON.stringify({ linkScanPath: '/p/sess-claude.jsonl' }),
    );
    writeCrumb('claude-code', 'ppid', '424242', 'sess-claude');
    writeCrumb('claude-code', 'ppid', '424243', 'sess-claude');
    writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-claude');
    return jobDir;
  }

  it("does not hand a Kiro engine any of a Claude Code session's sources", () => {
    const jobDir = writeClaudeSession();
    const kiro = sessionBreadcrumbs(tmpDir, KIRO);
    expect(kiro.jobDir(jobDir)).toBeNull();
    expect(kiro.ppid(424242)).toBeNull();
    expect(kiro.ancestors([1, 424243])).toBeNull();
    expect(kiro.cwd('/projects/shared')).toBeNull();
  });

  it("does not hand a Claude Code engine a Kiro session's breadcrumbs", () => {
    writeCrumb('kiro', 'ppid', '424242', 'sess-kiro');
    writeCrumb('kiro', 'cwd', '-projects-shared', 'sess-kiro');
    const claude = sessionBreadcrumbs(tmpDir, CLAUDE);
    expect(claude.ppid(424242)).toBeNull();
    expect(claude.cwd('/projects/shared')).toBeNull();
  });

  it("hands each engine its own writer's breadcrumbs", () => {
    const jobDir = writeClaudeSession();
    writeCrumb('kiro', 'ppid', '424242', 'sess-kiro');
    writeCrumb('kiro', 'cwd', '-projects-shared', 'sess-kiro');
    const claude = sessionBreadcrumbs(tmpDir, CLAUDE);
    expect(claude.jobDir(jobDir)).toBe('sess-claude');
    expect(claude.ppid(424242)).toBe('sess-claude');
    expect(claude.ancestors([1, 424243])?.sessionId).toBe('sess-claude');
    expect(claude.cwd('/projects/shared')).toBe('sess-claude');
    expect(sessionBreadcrumbs(tmpDir, KIRO).ppid(424242)).toBe('sess-kiro');
    expect(sessionBreadcrumbs(tmpDir, KIRO).cwd('/projects/shared')).toBe('sess-kiro');
  });

  it('hands an engine whose hooks write no breadcrumb nothing, untagged ones included', () => {
    const jobDir = writeClaudeSession();
    writeCrumb(null, 'ppid', '424242', 'sess-old');
    writeCrumb(null, 'cwd', '-projects-shared', 'sess-old');
    const cursor = sessionBreadcrumbs(tmpDir, []);
    expect(cursor.jobDir(jobDir)).toBeNull();
    expect(cursor.ppid(424242)).toBeNull();
    expect(cursor.cwd('/projects/shared')).toBeNull();
  });

  it('counts an untagged breadcrumb only once rewritten since this process started', () => {
    const path = writeCrumb(null, 'cwd', '-projects-shared', 'sess-old-collector');
    const startedAt = Date.now();
    const before = new Date(startedAt - 60_000);
    utimesSync(path, before, before);
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBeNull();
    const after = new Date(startedAt + 1_000);
    utimesSync(path, after, after);
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBe(
      'sess-old-collector',
    );
  });

  it('ignores an untagged breadcrumb a current collector also filed under its writer', () => {
    writeCrumb('claude-code', 'ppid', '424242', 'sess-claude');
    writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-claude');
    writeCrumb(null, 'ppid', '424242', 'sess-claude');
    writeCrumb(null, 'cwd', '-projects-shared', 'sess-claude');
    const startedAt = Date.now() - 60_000;
    const kiro = sessionBreadcrumbs(tmpDir, KIRO, startedAt);
    expect(kiro.ppid(424242)).toBeNull();
    expect(kiro.cwd('/projects/shared')).toBeNull();
    expect(sessionBreadcrumbs(tmpDir, CLAUDE, startedAt).cwd('/projects/shared')).toBe(
      'sess-claude',
    );
  });

  it("counts an older collector's unchanged cwd breadcrumb once its session logs an event after a restart", () => {
    const startedAt = Date.now();
    const before = new Date(startedAt - 60_000);
    const cwdCrumb = writeCrumb(null, 'cwd', '-projects-shared', 'sess-old-collector');
    utimesSync(cwdCrumb, before, before);
    const ppidCrumb = writeCrumb(null, 'ppid', '424250', 'sess-old-collector');
    utimesSync(ppidCrumb, before, before);
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBeNull();
    const after = new Date(startedAt + 1_000);
    utimesSync(ppidCrumb, after, after);
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBe(
      'sess-old-collector',
    );
  });

  it('ignores a fresh untagged ppid breadcrumb that names a different session', () => {
    const startedAt = Date.now();
    const before = new Date(startedAt - 60_000);
    utimesSync(writeCrumb(null, 'cwd', '-projects-shared', 'sess-quiet'), before, before);
    writeCrumb(null, 'ppid', '424251', 'sess-someone-else');
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBeNull();
  });

  it("keeps an older collector's day-old cwd breadcrumb while its session's ppid breadcrumb stays fresh", () => {
    const startedAt = Date.now() - 60_000;
    const old = new Date(startedAt - 13 * 60 * 60 * 1000);
    utimesSync(writeCrumb(null, 'cwd', '-projects-shared', 'sess-long-running'), old, old);
    writeCrumb(null, 'ppid', '424252', 'sess-long-running');
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBe(
      'sess-long-running',
    );
  });

  it('ignores an untagged breadcrumb whose session a writer filed under another key', () => {
    writeCrumb('claude-code', 'ppid', '424242', 'sess-claude-a');
    writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-claude-b');
    writeCrumb(null, 'cwd', '-projects-shared', 'sess-claude-a');
    const startedAt = Date.now() - 60_000;
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBeNull();
  });

  it('keeps skipping an untagged breadcrumb once its session was seen under a writer', () => {
    writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-claude');
    writeCrumb(null, 'cwd', '-projects-shared', 'sess-claude');
    const kiro = sessionBreadcrumbs(tmpDir, KIRO, Date.now() - 60_000);
    expect(kiro.cwd('/projects/shared')).toBeNull();
    rmSync(resolve(tmpDir, 'breadcrumbs'), { recursive: true, force: true });
    expect(kiro.cwd('/projects/shared')).toBeNull();
  });

  it("prefers the engine's own writer over a fresher unattributed or untagged breadcrumb", () => {
    const startedAt = Date.now();
    const before = new Date(startedAt - 60_000);
    const after = new Date(startedAt + 1_000);
    utimesSync(writeCrumb('kiro', 'cwd', '-projects-shared', 'sess-kiro'), before, before);
    utimesSync(writeCrumb('unattributed', 'cwd', '-projects-shared', 'sess-other'), after, after);
    utimesSync(writeCrumb(null, 'cwd', '-projects-shared', 'sess-old-collector'), after, after);
    expect(sessionBreadcrumbs(tmpDir, KIRO, startedAt).cwd('/projects/shared')).toBe('sess-kiro');
  });

  it("walks ancestors closest first within the engine's own writers before unattributed", () => {
    const writers = ['copilot-sdk', 'copilot', 'unattributed'];
    const startedAt = Date.now() - 60_000;
    const newer = new Date(Date.now() + 1_000);
    writeCrumb('copilot', 'ppid', '424270', 'sess-closest');
    utimesSync(writeCrumb('copilot-sdk', 'ppid', '424271', 'sess-farther'), newer, newer);
    utimesSync(writeCrumb('unattributed', 'ppid', '424269', 'sess-other'), newer, newer);
    expect(
      sessionBreadcrumbs(tmpDir, writers, startedAt).ancestors([1, 424269, 424270, 424271])
        ?.sessionId,
    ).toBe('sess-closest');
  });

  it("adopts the engine's first writer over a fresher breadcrumb from a later writer", () => {
    const writers = ['copilot-sdk', 'copilot', 'unattributed'];
    const startedAt = Date.now();
    const at = (offsetMs: number) => new Date(startedAt + offsetMs);
    utimesSync(
      writeCrumb('copilot-sdk', 'cwd', '-projects-shared', 'sess-sdk'),
      at(-60_000),
      at(-60_000),
    );
    utimesSync(
      writeCrumb('copilot', 'cwd', '-projects-shared', 'sess-vscode'),
      at(1_000),
      at(1_000),
    );
    expect(sessionBreadcrumbs(tmpDir, writers, startedAt).cwd('/projects/shared')).toBe('sess-sdk');
  });

  it.each([
    [11 * 60, 'sess-kiro'],
    [12 * 60 - 1, 'sess-kiro'],
    [13 * 60, 'sess-live'],
  ])(
    "reads past the engine's own cwd breadcrumb only once its session is idle past 12 hours (%i minutes)",
    (idleMinutes, expected) => {
      const idleSince = new Date(Date.now() - idleMinutes * 60_000);
      utimesSync(writeCrumb('kiro', 'cwd', '-projects-shared', 'sess-kiro'), idleSince, idleSince);
      utimesSync(writeCrumb('kiro', 'ppid', '424290', 'sess-kiro'), idleSince, idleSince);
      writeCrumb('unattributed', 'cwd', '-projects-shared', 'sess-live');
      expect(sessionBreadcrumbs(tmpDir, ['kiro', 'unattributed']).cwd('/projects/shared')).toBe(
        expected,
      );
    },
  );

  it("keeps an older collector's day-old tagged cwd breadcrumb while its session's ppid breadcrumb stays fresh", () => {
    const old = new Date(Date.now() - 30 * 60 * 60 * 1000);
    utimesSync(writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-long'), old, old);
    utimesSync(writeCrumb('claude-code', 'ppid', '424291', 'sess-long'), old, old);
    writeCrumb('claude-code', 'ppid', '424292', 'sess-long');
    expect(sessionBreadcrumbs(tmpDir, CLAUDE).cwd('/projects/shared')).toBe('sess-long');
  });

  it('skips a tagged cwd breadcrumb whose session went quiet 13 hours ago', () => {
    const stale = new Date(Date.now() - 13 * 60 * 60 * 1000);
    utimesSync(writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-over'), stale, stale);
    utimesSync(writeCrumb('claude-code', 'ppid', '424293', 'sess-over'), stale, stale);
    writeCrumb('claude-code', 'ppid', '424294', 'sess-someone-else');
    expect(sessionBreadcrumbs(tmpDir, CLAUDE).cwd('/projects/shared')).toBeNull();
  });

  it('walks past a tagged closest untagged ancestor to an acceptable farther one', () => {
    writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-claude');
    writeCrumb(null, 'ppid', '424280', 'sess-claude');
    writeCrumb(null, 'ppid', '424281', 'sess-old-collector');
    const kiro = sessionBreadcrumbs(tmpDir, KIRO, Date.now() - 60_000);
    expect(kiro.ancestors([1, 424280, 424281])?.sessionId).toBe('sess-old-collector');
  });

  it.each(['kiro', 'copilot', 'copilot-app', 'copilot-sdk'])(
    'hands a %s engine the breadcrumbs of hooks that stamp no engine',
    (platformName) => {
      writeCrumb('unattributed', 'cwd', '-projects-shared', 'sess-unstamped');
      const adapter = createDefaultRegistry()
        .getRegistered()
        .find((a) => a.platformName === platformName)!;
      const engine = sessionBreadcrumbs(tmpDir, sessionBreadcrumbWriters(adapter));
      expect(engine.cwd('/projects/shared')).toBe('sess-unstamped');
    },
  );

  const STAMPED_HOOK_ENGINES = ['codex', 'droid', 'gemini-cli', 'opencode', 'kilocode'];

  it.each(STAMPED_HOOK_ENGINES)(
    "hands a %s engine only its own writer's breadcrumbs, never unattributed or another engine's",
    (platformName) => {
      const adapter = createDefaultRegistry()
        .getRegistered()
        .find((a) => a.platformName === platformName)!;
      const engine = () => sessionBreadcrumbs(tmpDir, sessionBreadcrumbWriters(adapter));
      writeCrumb('unattributed', 'ppid', '424242', 'sess-unstamped');
      writeCrumb('unattributed', 'cwd', '-projects-shared', 'sess-unstamped');
      for (const other of STAMPED_HOOK_ENGINES.filter((w) => w !== platformName)) {
        writeCrumb(other, 'ppid', '424242', `sess-${other}`);
        writeCrumb(other, 'cwd', '-projects-shared', `sess-${other}`);
      }
      expect(engine().ppid(424242)).toBeNull();
      expect(engine().cwd('/projects/shared')).toBeNull();
      writeCrumb(platformName, 'ppid', '424242', `sess-${platformName}`);
      writeCrumb(platformName, 'cwd', '-projects-shared', `sess-${platformName}`);
      expect(engine().ppid(424242)).toBe(`sess-${platformName}`);
      expect(engine().cwd('/projects/shared')).toBe(`sess-${platformName}`);
    },
  );

  describe('a hook with no engine stamp', () => {
    const writersOf = (platformName: string) =>
      sessionBreadcrumbWriters(
        createDefaultRegistry()
          .getRegistered()
          .find((a) => a.platformName === platformName)!,
      );
    const stampWarnings = () =>
      stderrSpy.mock.calls.filter((call: unknown[]) => String(call[0]).includes('no engine stamp'))
        .length;

    /** Runs the resolver for `ms`, then reports what it adopted and how often it flagged a missing stamp. */
    async function resolveFor(writers: readonly string[], ms: number, during?: () => void) {
      const abort = new AbortController();
      const onUnstampedHook = jest.fn();
      let adopted: string | null = null;
      const pending = resolveSessionId({
        writers,
        claudeJobDir: null,
        ppid: 424242,
        ancestorPids: [424242, 424243, 424244],
        cwd: '/projects/shared',
        storagePath: tmpDir,
        signal: abort.signal,
        onUnstampedHook,
      }).then(
        (sid) => (adopted = sid),
        () => undefined,
      );
      if (during) setTimeout(during, ms / 2);
      await new Promise((r) => setTimeout(r, ms));
      abort.abort();
      await pending;
      return { adopted, flagged: onUnstampedHook.mock.calls.length, warnings: stampWarnings() };
    }

    it.each(STAMPED_HOOK_ENGINES)(
      "flags it once, and never adopts its session, when it is a %s server's parent's",
      async (platformName) => {
        writeCrumb('unattributed', 'ppid', '424242', 'sess-unstamped');
        expect(await resolveFor(writersOf(platformName), 900)).toEqual({
          adopted: null,
          flagged: 1,
          warnings: 1,
        });
      },
    );

    it("flags it when it is a server's grandparent's", async () => {
      writeCrumb('unattributed', 'ppid', '424244', 'sess-unstamped');
      expect(await resolveFor(['codex'], 400)).toMatchObject({ adopted: null, flagged: 1 });
    });

    it('stays silent for a cwd match, an unrelated pid or a breadcrumb older than the server', async () => {
      writeCrumb('unattributed', 'cwd', '-projects-shared', 'sess-same-project');
      writeCrumb('unattributed', 'ppid', '515151', 'sess-other-engine');
      const old = new Date(Date.now() - process.uptime() * 1000 - 60_000);
      utimesSync(writeCrumb('unattributed', 'ppid', '424243', 'sess-old'), old, old);
      expect(await resolveFor(['codex'], 400)).toEqual({ adopted: null, flagged: 0, warnings: 0 });
    });

    it("stays silent when the engine's own writer has the session", async () => {
      writeCrumb('unattributed', 'ppid', '424243', 'sess-unstamped');
      writeCrumb('codex', 'ppid', '424244', 'sess-codex');
      expect(await resolveFor(['codex'], 400)).toEqual({
        adopted: 'sess-codex',
        flagged: 0,
        warnings: 0,
      });
    });

    it('adopts a stamped breadcrumb that arrives after the flag', async () => {
      writeCrumb('unattributed', 'ppid', '424242', 'sess-unstamped');
      const result = await resolveFor(['codex'], 1200, () =>
        writeCrumb('codex', 'ppid', '424242', 'sess-codex'),
      );
      expect(result).toEqual({ adopted: 'sess-codex', flagged: 1, warnings: 1 });
    });

    it.each(['claude-code', 'kiro', 'copilot', 'generic-mcp', 'cursor', 'amazon-q'])(
      'stays silent for a %s server, whose hooks need no stamp or which reads them',
      async (platformName) => {
        writeCrumb('unattributed', 'ppid', '424242', 'sess-unstamped');
        expect(await resolveFor(writersOf(platformName), 400)).toMatchObject({
          flagged: 0,
          warnings: 0,
        });
      },
    );
  });

  it.each(['generic-mcp', 'cursor'])(
    'hands a %s engine no breadcrumb, even those of hooks that stamp no engine',
    (platformName) => {
      writeCrumb('unattributed', 'cwd', '-projects-shared', 'sess-unstamped');
      const adapter = createDefaultRegistry()
        .getRegistered()
        .find((a) => a.platformName === platformName)!;
      const engine = sessionBreadcrumbs(tmpDir, sessionBreadcrumbWriters(adapter));
      expect(engine.cwd('/projects/shared')).toBeNull();
    },
  );

  it("keeps a Kiro engine polling past a Claude Code session's sources until its own appears", async () => {
    const jobDir = writeClaudeSession();
    const pending = resolveSessionId({
      writers: KIRO,
      claudeJobDir: jobDir,
      ppid: 424242,
      ancestorPids: [424242, 424243],
      cwd: '/projects/shared',
      storagePath: tmpDir,
      suppressWarn: true,
    });
    setTimeout(() => writeCrumb('kiro', 'cwd', '-projects-shared', 'sess-kiro'), 400);
    await expect(pending).resolves.toBe('sess-kiro');
  });

  it("does not correct a Kiro engine onto a Claude Code session's ppid breadcrumb", async () => {
    writeCrumb('claude-code', 'ppid', '424242', 'sess-claude');
    const pending = watchPpidBreadcrumb({ writers: KIRO, ppid: 424242, storagePath: tmpDir });
    setTimeout(() => writeCrumb('kiro', 'ppid', '424242', 'sess-kiro'), 400);
    await expect(pending).resolves.toBe('sess-kiro');
  });

  it("does not correct a Kiro engine onto a Claude Code session's cwd breadcrumb", async () => {
    writeCrumb('claude-code', 'cwd', '-projects-shared', 'sess-claude');
    writeFileSync(resolve(tmpDir, 'buffer-sess-claude.jsonl'), '{}\n');
    writeFileSync(resolve(tmpDir, 'buffer-sess-kiro.jsonl'), '{}\n');
    const pending = watchCwdBreadcrumbForCorrection({
      writers: KIRO,
      staleId: 'sess-guess',
      cwd: '/projects/shared',
      storagePath: tmpDir,
    });
    setTimeout(() => writeCrumb('kiro', 'cwd', '-projects-shared', 'sess-kiro'), 400);
    await expect(pending).resolves.toBe('sess-kiro');
  });
});
