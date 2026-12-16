import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import {
  EVENT_PROPERTIES,
  EVENTS,
  FEATURES,
  MAX_UNANSWERED_PROMPTS,
  NEVER_SENT,
  REPORT_SUMMARY,
  SHOW_COMMAND,
} from './constants.js';
import { buildPreview } from './preview.js';
import { UsageCounters } from './counters.js';
import { buildEvent } from './events.js';
import { runReportTick, type ReportInputs } from './reporter.js';
import { ignoredTurnOn, resolveUsageReports } from './resolve.js';
import { UsageReportSender, type FetchFn } from './sender.js';
import {
  disable,
  getOrCreateInstallId,
  mayPrompt,
  readConsent,
  readInstallId,
  recordAnswer,
  recordDismissed,
  resetInstallId,
  usageReportsDir,
} from './state.js';
import {
  ANSWER_MESSAGES,
  askInTerminal,
  askUsageReportsInWizard,
  terminalSummary,
} from './wizard.js';
import { runUsageReportsCli } from './cli.js';
import { UsageReportsService } from './service.js';
import type { McpServerConfig } from '../config.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { consentSelect } from './consent-prompt.js';

const CANCEL = Symbol('clack:cancel');
jest.mock('@clack/prompts', () => ({
  note: jest.fn(),
  isCancel: (v: unknown) => v === CANCEL,
}));
jest.mock('./consent-prompt.js', () => ({ consentSelect: jest.fn() }));
const mockSelect = consentSelect as unknown as jest.Mock<(...args: unknown[]) => Promise<unknown>>;

let dir: string;
let home: string;
const ENV_KEYS = [
  'HOME',
  'NEW_RELIC_AI_MCP_STORAGE_PATH',
  'CI',
  'GITHUB_ACTIONS',
  'DO_NOT_TRACK',
  'NEW_RELIC_AI_USAGE_REPORTS',
  'CLAUDE_CODE_ENTRYPOINT',
  'NEW_RELIC_AI_HIGH_SECURITY',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  mockSelect.mockReset();
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  home = mkdtempSync(join(tmpdir(), 'usage-reports-'));
  dir = join(home, '.newrelic-preflight', 'usage-reports');
  for (const k of ENV_KEYS) delete process.env[k];
  // Jest's process.env doesn't reach os.homedir(), so point storage here explicitly.
  process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = join(home, '.newrelic-preflight');
});

const ttyBefore = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
function setTty(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
}

afterEach(() => {
  setTty(undefined);
  Object.defineProperty(process.stdin, 'isTTY', { value: ttyBefore.stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: ttyBefore.stdout, configurable: true });
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(home, { recursive: true, force: true });
  jest.restoreAllMocks();
});

const unasked = () => readConsent(dir);

function makeInputs(): ReportInputs {
  return {
    install: {
      version: '1.0.0',
      os: 'darwin',
      arch: 'arm64',
      node_major: 22,
      adapter: 'claude-code',
      install_channel: 'npm',
      mode: 'local',
      hooks_installed: true,
    },
    features: Object.fromEntries(FEATURES.map((f) => [f, false])) as ReportInputs['features'],
  };
}

function makeSender(fetchFn: FetchFn, debug = false): UsageReportSender {
  return new UsageReportSender({ dir, debug, fetchFn, stderr: () => undefined });
}

const identity = () => ({
  installId: getOrCreateInstallId(dir),
  sessionId: '00000000-0000-4000-8000-000000000000',
  fieldListVersion: 1,
});

describe('resolveUsageReports', () => {
  it('is unasked and off with nothing set', () => {
    expect(
      resolveUsageReports({
        highSecurity: false,
        configValue: undefined,
        consent: unasked(),
        env: {},
      }),
    ).toEqual({
      enabled: false,
      reason: 'unasked',
    });
  });

  it('applies the rules in order', () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const consent = readConsent(dir);
    const r = (env: NodeJS.ProcessEnv, highSecurity = false, configValue?: boolean) =>
      resolveUsageReports({ highSecurity, configValue, consent, env });
    expect(r({ NEW_RELIC_AI_USAGE_REPORTS: 'true' }, true)).toEqual({
      enabled: false,
      reason: 'high_security',
    });
    expect(r({ DO_NOT_TRACK: '1', NEW_RELIC_AI_USAGE_REPORTS: 'true' })).toEqual({
      enabled: false,
      reason: 'do_not_track',
    });
    expect(r({ NEW_RELIC_AI_USAGE_REPORTS: 'false' })).toEqual({ enabled: false, reason: 'env' });
    expect(r({ NEW_RELIC_AI_USAGE_REPORTS: 'true', CI: 'true' })).toEqual({
      enabled: false,
      reason: 'ci',
    });
    expect(r({ GITHUB_ACTIONS: 'true' }, false, true)).toEqual({ enabled: false, reason: 'ci' });
    expect(r({}, false, false)).toEqual({ enabled: false, reason: 'config' });
    expect(r({})).toEqual({ enabled: true, reason: 'answer' });
  });

  it('ignores an administrator setting that turns reports on, so only a yes does', () => {
    const r = (env: NodeJS.ProcessEnv, configValue?: boolean) =>
      resolveUsageReports({ highSecurity: false, configValue, consent: unasked(), env });
    expect(r({ NEW_RELIC_AI_USAGE_REPORTS: 'true' })).toEqual({
      enabled: false,
      reason: 'unasked',
    });
    expect(r({}, true)).toEqual({ enabled: false, reason: 'unasked' });
    expect(ignoredTurnOn(undefined, { NEW_RELIC_AI_USAGE_REPORTS: '1' })).toBe(
      'NEW_RELIC_AI_USAGE_REPORTS=true',
    );
    expect(ignoredTurnOn(true, {})).toBe('"usageReports": true in config.json');
    expect(ignoredTurnOn(false, { NEW_RELIC_AI_USAGE_REPORTS: 'false' })).toBeNull();
  });
});

describe('consent state', () => {
  it('creates the install ID only on yes, and "no" deletes it, queued data and the sent log', () => {
    expect(readInstallId(dir)).toBeNull();
    recordAnswer(dir, 'yes', 'setup_wizard');
    expect(readInstallId(dir)).toMatch(/^[0-9a-f-]{36}$/);
    mkdirSync(join(dir, 'pending'), { recursive: true });
    writeFileSync(join(dir, 'pending', 'x.json'), '{}');
    writeFileSync(join(dir, 'sent.log'), '{"event":{"anonymousId":"x"}}\n');
    recordAnswer(dir, 'no', 'dashboard_banner');
    expect(readInstallId(dir)).toBeNull();
    expect(existsSync(join(dir, 'pending'))).toBe(false);
    expect(existsSync(join(dir, 'sent.log'))).toBe(false);
    expect(readConsent(dir)).toMatchObject({ answer: 'no', answerSurface: 'dashboard_banner' });
  });

  it('stops asking after the unanswered-prompt limit', () => {
    for (let i = 0; i < MAX_UNANSWERED_PROMPTS; i++) {
      expect(mayPrompt(readConsent(dir))).toBe(true);
      recordDismissed(dir, 'tool_call_form');
    }
    expect(mayPrompt(readConsent(dir))).toBe(false);
  });
});

describe('buildEvent', () => {
  it('keeps only listed properties and never adds context', () => {
    const e = buildEvent(
      EVENTS.tool,
      {
        preflight_usage_date: '2026-11-01',
        preflight_tool_name: 'x',
        preflight_call_count: 2,
        path: '/etc',
        secret: 'nope',
      },
      identity(),
    );
    expect(e).not.toHaveProperty('context');
    expect(Object.keys(e.properties).sort()).toEqual(
      [
        'preflight_call_count',
        'event_type',
        'path',
        'platform',
        'section',
        'session_id',
        'preflight_tool_name',
        'preflight_usage_date',
      ].sort(),
    );
    expect(e.properties.path).toBe('/preflight/usage-reports');
  });

  it('drops fields newer than the consented field list', () => {
    const e = buildEvent(
      EVENTS.usage,
      { preflight_usage_date: '2026-11-01', preflight_sessions_observed: 1 },
      { ...identity(), fieldListVersion: 0 },
    );
    expect(e.properties).not.toHaveProperty('preflight_sessions_observed');
  });

  it('lists properties for every event', () => {
    for (const name of Object.values(EVENTS))
      expect(Object.keys(EVENT_PROPERTIES[name]).length).toBeGreaterThan(0);
  });
});

describe('runReportTick', () => {
  const ok: FetchFn = async () => ({ ok: true, status: 200 });

  it('sends the start report once a day across processes', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const calls: string[] = [];
    const fetchFn: FetchFn = async (_url, init) => {
      calls.push(JSON.parse(String(init.body)).event);
      return { ok: true, status: 200 };
    };
    const now = new Date('2026-11-02T12:00:00Z');
    const a = await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), { now });
    const b = await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), { now });
    expect(a.startReportSent).toBe(true);
    expect(b.startReportSent).toBe(false);
    expect(calls.filter((c) => c === EVENTS.install)).toHaveLength(1);
    expect(calls.filter((c) => c === EVENTS.feature)).toHaveLength(FEATURES.length);
  });

  it('summarizes a completed day from every process and deletes its pending files', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const day = () => new Date('2026-11-01T10:00:00Z');
    for (const sid of [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ]) {
      const c = new UsageCounters(dir, sid, false, day);
      c.recordToolCall('nr_observe_health');
      c.recordPageLoad();
      c.flush();
    }
    const bodies: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const fetchFn: FetchFn = async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return { ok: true, status: 200 };
    };
    const r = await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), {
      now: new Date('2026-11-02T01:00:00Z'),
    });
    expect(r.summariesSent).toEqual(['2026-11-01']);
    expect(
      bodies.find((b) => b.event === EVENTS.usage)?.properties.preflight_sessions_observed,
    ).toBe(2);
    expect(bodies.find((b) => b.event === EVENTS.tool)?.properties.preflight_call_count).toBe(2);
    expect(bodies.find((b) => b.event === EVENTS.dashboard)?.properties.preflight_page_loads).toBe(
      2,
    );
    expect(
      existsSync(join(dir, 'pending', '2026-11-01-11111111-1111-4111-8111-111111111111.json')),
    ).toBe(false);
  });

  it('releases the claim when a send fails so the next pass retries', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const now = new Date('2026-11-02T12:00:00Z');
    const fail: FetchFn = async () => ({ ok: false, status: 503 });
    expect(
      (await runReportTick(dir, makeSender(fail), makeInputs(), identity(), { now }))
        .startReportSent,
    ).toBe(false);
    expect(
      (await runReportTick(dir, makeSender(ok), makeInputs(), identity(), { now })).startReportSent,
    ).toBe(true);
  });

  it('debug mode sends nothing and leaves the real report to go out', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const fetchFn = jest.fn(ok);
    const now = new Date('2026-11-02T12:00:00Z');
    await runReportTick(dir, makeSender(fetchFn, true), makeInputs(), identity(), { now });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(
      (await runReportTick(dir, makeSender(ok), makeInputs(), identity(), { now })).startReportSent,
    ).toBe(true);
    expect(readFileSync(join(dir, 'sent.log'), 'utf-8')).toContain(EVENTS.install);
  });

  it('resends only the events that failed, so nothing is counted twice', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const now = new Date('2026-11-02T12:00:00Z');
    const sent: string[] = [];
    let call = 0;
    const flaky: FetchFn = async (_url, init) => {
      call++;
      if (call === 2) return { ok: false, status: 503 };
      const body = JSON.parse(String(init.body));
      sent.push(`${body.event}:${body.properties.preflight_feature ?? ''}`);
      return { ok: true, status: 200 };
    };
    const first = await runReportTick(dir, makeSender(flaky), makeInputs(), identity(), { now });
    const second = await runReportTick(dir, makeSender(flaky), makeInputs(), identity(), { now });
    expect(first.startReportSent).toBe(false);
    expect(second.startReportSent).toBe(true);
    expect(sent).toHaveLength(1 + FEATURES.length);
    expect(new Set(sent).size).toBe(sent.length);
  });

  it('keeps a day queued until every event of its summary is sent', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const c = new UsageCounters(
      dir,
      identity().sessionId,
      false,
      () => new Date('2026-11-01T10:00:00Z'),
    );
    c.recordToolCall('nr_observe_health');
    c.flush();
    const now = new Date('2026-11-02T12:00:00Z');
    const pendingFile = join(dir, 'pending', `2026-11-01-${identity().sessionId}.json`);
    const sent: string[] = [];
    const failTools: FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init.body));
      if (body.event === EVENTS.tool) return { ok: false, status: 503 };
      sent.push(body.event);
      return { ok: true, status: 200 };
    };
    expect(
      (await runReportTick(dir, makeSender(failTools), makeInputs(), identity(), { now }))
        .summariesSent,
    ).toEqual([]);
    expect(existsSync(pendingFile)).toBe(true);
    const fetchFn = jest.fn(ok);
    expect(
      (await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), { now }))
        .summariesSent,
    ).toEqual(['2026-11-01']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(sent.filter((e) => e === EVENTS.usage)).toHaveLength(1);
    expect(existsSync(pendingFile)).toBe(false);
  });

  it('takes over a claim whose process vanished, and leaves a live one alone', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const now = new Date('2026-11-02T12:00:00Z');
    const claims = join(dir, 'claims');
    mkdirSync(claims, { recursive: true });
    const live = join(claims, 'start-2026-11-02-install');
    writeFileSync(live, 'claimed');
    const sent: string[] = [];
    const fetchFn: FetchFn = async (_url, init) => {
      sent.push(JSON.parse(String(init.body)).event);
      return { ok: true, status: 200 };
    };
    await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), { now });
    expect(sent).not.toContain(EVENTS.install);

    const twoHoursAgo = (now.getTime() - 2 * 60 * 60_000) / 1000;
    utimesSync(live, twoHoursAgo, twoHoursAgo);
    await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), { now });
    expect(sent.filter((e) => e === EVENTS.install)).toHaveLength(1);
  });

  it('deletes pending counts and claims older than seven days', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const now = new Date('2026-11-20T12:00:00Z');
    mkdirSync(join(dir, 'pending'), { recursive: true });
    mkdirSync(join(dir, 'claims'), { recursive: true });
    const oldPending = join(dir, 'pending', 'old.json');
    const oldClaim = join(dir, 'claims', 'summary-2026-11-01-daily_usage');
    const freshClaim = join(dir, 'claims', 'summary-2026-11-19-daily_usage');
    for (const f of [oldPending, oldClaim, freshClaim]) writeFileSync(f, 'sent');
    const eightDaysAgo = (now.getTime() - 8 * 24 * 60 * 60_000) / 1000;
    utimesSync(oldPending, eightDaysAgo, eightDaysAgo);
    utimesSync(oldClaim, eightDaysAgo, eightDaysAgo);
    await runReportTick(dir, makeSender(ok), makeInputs(), identity(), { now });
    expect(existsSync(oldPending)).toBe(false);
    expect(existsSync(oldClaim)).toBe(false);
    expect(existsSync(freshClaim)).toBe(true);
  });

  it('refuses redirects, so a report only ever reaches the endpoint', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const inits: RequestInit[] = [];
    const fetchFn: FetchFn = async (_url, init) => {
      inits.push(init);
      return { ok: true, status: 200 };
    };
    await runReportTick(dir, makeSender(fetchFn), makeInputs(), identity(), {
      now: new Date('2026-11-02T12:00:00Z'),
    });
    expect(inits.length).toBeGreaterThan(0);
    for (const init of inits) expect(init.redirect).toBe('error');
  });
});

describe('askInTerminal', () => {
  it('offers Yes first and records each choice', async () => {
    mockSelect.mockResolvedValueOnce('dismissed');
    expect(await askInTerminal('cli_enable', dir)).toBe('dismissed');
    expect(mockSelect.mock.calls[0]?.[0]).toMatchObject({ options: [{ value: 'yes' }, {}, {}] });
    expect(readConsent(dir)).toMatchObject({ answer: null, unansweredPrompts: 1 });

    mockSelect.mockResolvedValueOnce(CANCEL);
    expect(await askInTerminal('cli_enable', dir)).toBe('dismissed');
    expect(readConsent(dir).unansweredPrompts).toBe(2);

    mockSelect.mockResolvedValueOnce('yes');
    expect(await askInTerminal('setup_wizard', dir)).toBe('yes');
    expect(readConsent(dir)).toMatchObject({ answer: 'yes', answerSurface: 'setup_wizard' });
    expect(readInstallId(dir)).not.toBeNull();
  });
});

const serviceFetch = jest.fn<FetchFn>();

const makeService = () =>
  new UsageReportsService({
    // Every field the start report reads, so a tick runs to the send.
    config: {
      storagePath: join(home, '.newrelic-preflight'),
      highSecurity: false,
      usageReports: undefined,
      dashboard: { openOnStart: false },
      mode: 'local',
      otlp: { endpoint: null, receiverEnabled: false },
      proxyUpstreams: [],
      sessionBudgetUsd: null,
      dailyBudgetUsd: null,
      weeklyBudgetUsd: null,
      digestWebhookUrl: null,
      alerts: { enabled: false },
      tiers: [],
      companionMode: false,
    } as unknown as McpServerConfig,
    adapterName: () => 'claude-code',
    hooksInstalled: () => true,
    fetchFn: serviceFetch,
  });

beforeEach(() => {
  serviceFetch.mockReset();
  serviceFetch.mockResolvedValue({ ok: true, status: 200 });
});

describe('UsageReportsService.tick', () => {
  it('stops at once when another process records a no', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const service = makeService();
    expect(service.status().enabled).toBe(true);
    disable(dir);
    expect(await service.tick()).toBeNull();
    expect(serviceFetch).not.toHaveBeenCalled();
  });

  it('sends with a new session_id once the install ID is reset', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-02T12:00:00Z'), doNotFake: ['setImmediate'] });
    try {
      recordAnswer(dir, 'yes', 'cli_enable');
      const service = makeService();
      const installEvents = () =>
        serviceFetch.mock.calls
          .map(([, init]) => JSON.parse(String(init.body)))
          .filter((b) => b.event === EVENTS.install);
      await service.tick();
      resetInstallId(dir);
      jest.setSystemTime(new Date('2026-11-03T12:00:00Z'));
      await service.tick();
      const [before, after] = installEvents();
      expect(after.anonymousId).not.toBe(before.anonymousId);
      expect(after.properties.session_id).not.toBe(before.properties.session_id);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('UsageReportsService.start', () => {
  it('logs a warning naming a setting that asked to turn reports on', () => {
    process.env.NEW_RELIC_AI_USAGE_REPORTS = 'true';
    const stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const service = makeService();
    service.start();
    service.stop();
    const warning = stderr.mock.calls
      .map(([chunk]) => String(chunk))
      .find((line) => line.includes('Ignored NEW_RELIC_AI_USAGE_REPORTS=true'));
    expect(warning).toBeDefined();
    expect(JSON.parse(warning!)).toMatchObject({ level: 'warn', component: 'usage-reports' });
    expect(service.status()).toEqual({ enabled: false, reason: 'unasked' });
  });
});

describe('UsageReportsService.askWithForm', () => {
  const makeServer = (answer: () => Promise<{ action: string; content?: object }>) =>
    ({
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: answer,
    }) as unknown as Server;

  it("doesn't count a form the client cancelled without showing it", async () => {
    const outcome = await makeService().askWithForm(
      makeServer(async () => ({ action: 'cancel' })),
      'session_start_form',
    );
    expect(outcome).toBe('not_shown');
    expect(readConsent(dir).unansweredPrompts).toBe(0);
  });

  it('counts a cancel that took a person long enough to read the form', async () => {
    const t0 = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => t0);
    const outcome = await makeService().askWithForm(
      makeServer(async () => {
        jest.spyOn(Date, 'now').mockImplementation(() => t0 + 5_000);
        return { action: 'cancel' };
      }),
      'session_start_form',
    );
    expect(outcome).toBe('dismissed');
    expect(readConsent(dir).unansweredPrompts).toBe(1);
  });

  it('asks in four lines that fit an 80-column terminal', async () => {
    const elicit = jest.fn(async (_req: { message: string }) => ({ action: 'cancel' }));
    await makeService().askWithForm(makeServer(elicit as never), 'tool_call_form');
    const lines = elicit.mock.calls[0]?.[0].message.split('\n') ?? [];
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(76);
    expect(lines[2]).toContain(SHOW_COMMAND);
    expect(lines[3]).toMatch(/^https:\/\/github\.com\/.+\/blob\/v[^/]+\/PRIVACY\.md$/);
  });

  it("doesn't record an instant Accept, which no one could have read", async () => {
    const outcome = await makeService().askWithForm(
      makeServer(async () => ({ action: 'accept' })),
      'tool_call_form',
    );
    expect(outcome).toBe('not_shown');
    expect(readConsent(dir).answer).toBeNull();
  });

  it.each([
    ['accept', 'yes'],
    ['decline', 'no'],
  ])('records %s as %s once a person has had time to read the form', async (action, answer) => {
    const t0 = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => t0);
    const outcome = await makeService().askWithForm(
      makeServer(async () => {
        jest.spyOn(Date, 'now').mockImplementation(() => t0 + 5_000);
        return { action };
      }),
      'tool_call_form',
    );
    expect(outcome).toBe(answer);
    expect(readConsent(dir).answer).toBe(answer);
  });

  it.each([
    [299, 'not_shown', null],
    [300, 'yes', 'yes'],
  ])('treats an Accept after %ims as %s', async (elapsedMs, outcome, answer) => {
    const t0 = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => t0);
    const result = await makeService().askWithForm(
      makeServer(async () => {
        jest.spyOn(Date, 'now').mockImplementation(() => t0 + elapsedMs);
        return { action: 'accept' };
      }),
      'tool_call_form',
    );
    expect(result).toBe(outcome);
    expect(readConsent(dir).answer).toBe(answer);
  });

  it('opens the form at startup on its own, retrying while the client cancels instantly', async () => {
    jest.useFakeTimers();
    try {
      const elicit = jest
        .fn<() => Promise<{ action: string; content?: object }>>()
        .mockResolvedValueOnce({ action: 'cancel' })
        .mockImplementationOnce(async () => {
          jest.setSystemTime(Date.now() + 5_000);
          return { action: 'decline' };
        });
      makeService().askWhenClientIsReady(makeServer(elicit), [100, 200, 300]);
      await jest.advanceTimersByTimeAsync(99);
      expect(elicit).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(elicit).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(elicit).toHaveBeenCalledTimes(2);
      expect(readConsent(dir)).toMatchObject({ answer: 'no', answerSurface: 'session_start_form' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks once per session: no startup form after a tool call opened one', async () => {
    jest.useFakeTimers();
    try {
      // Still open when the startup timer fires; a person answers after five seconds.
      const elicit = jest.fn(
        () =>
          new Promise<{ action: string }>((resolve) =>
            setTimeout(() => resolve({ action: 'accept' }), 5_000),
          ),
      );
      const service = makeService();
      const server = makeServer(elicit);
      service.maybeAskAtToolCall(server);
      service.askWhenClientIsReady(server, [100]);
      await jest.advanceTimersByTimeAsync(6_000);
      expect(elicit).toHaveBeenCalledTimes(1);
      expect(readConsent(dir).answer).toBe('yes');
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks again after a tool-call form the client cancelled without showing it', async () => {
    jest.useFakeTimers();
    try {
      const elicit = jest
        .fn<() => Promise<{ action: string; content?: object }>>()
        .mockResolvedValueOnce({ action: 'cancel' })
        .mockImplementationOnce(async () => {
          jest.setSystemTime(Date.now() + 5_000);
          return { action: 'decline' };
        });
      const service = makeService();
      const server = makeServer(elicit);
      service.maybeAskAtToolCall(server);
      await jest.advanceTimersByTimeAsync(0);
      service.askWhenClientIsReady(server, [100]);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(elicit).toHaveBeenCalledTimes(2);
      expect(readConsent(dir)).toMatchObject({ answer: 'no', answerSurface: 'session_start_form' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops opening forms in a process whose client never shows them', async () => {
    const elicit = jest.fn(async () => ({ action: 'cancel' }));
    const service = makeService();
    const server = makeServer(elicit);
    for (let i = 0; i < 10; i++) {
      service.maybeAskAtToolCall(server);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(elicit).toHaveBeenCalledTimes(3);
    expect(readConsent(dir).unansweredPrompts).toBe(0);
  });

  it("doesn't count a form the client rejected at once", async () => {
    const outcome = await makeService().askWithForm(
      makeServer(async () => {
        throw new Error('elicitation not supported');
      }),
      'tool_call_form',
    );
    expect(outcome).toBe('not_shown');
    expect(readConsent(dir).unansweredPrompts).toBe(0);
  });

  it('counts a form that failed after a person had time to see it', async () => {
    const t0 = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => t0);
    const outcome = await makeService().askWithForm(
      makeServer(async () => {
        jest.spyOn(Date, 'now').mockImplementation(() => t0 + 5_000);
        throw new Error('timed out');
      }),
      'tool_call_form',
    );
    expect(outcome).toBe('dismissed');
    expect(readConsent(dir).unansweredPrompts).toBe(1);
  });

  it("skips the desktop app, which can't show forms", async () => {
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop-3p';
    const elicit = jest.fn(async () => ({ action: 'cancel' }));
    expect(await makeService().askWithForm(makeServer(elicit), 'tool_call_form')).toBe(
      'unsupported',
    );
    expect(elicit).not.toHaveBeenCalled();
  });
});

describe('preflight usage-reports disable', () => {
  const run = async (args: string[]): Promise<{ code: number; out: string }> => {
    let out = '';
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const code = await runUsageReportsCli(args);
    return { code, out };
  };

  it('turns reports off and deletes the install ID', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const { code } = await run(['disable']);
    expect(code).toBe(0);
    expect(readConsent(dir).answer).toBe('no');
    expect(readInstallId(dir)).toBeNull();
  });

  it('records the no even when an env var asks to turn reports on', async () => {
    process.env.NEW_RELIC_AI_USAGE_REPORTS = 'true';
    const { code } = await run(['disable']);
    expect(code).toBe(0);
    expect(readConsent(dir).answer).toBe('no');
  });
});

describe('preflight usage-reports status, enable, show and reset-id', () => {
  const run = async (args: string[]): Promise<{ code: number; out: string }> => {
    let out = '';
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const code = await runUsageReportsCli(args);
    return { code, out };
  };

  it('status says nothing is sent until you choose, and how to choose', async () => {
    const { code, out } = await run(['status']);
    expect(code).toBe(0);
    expect(out).toContain('not set: nothing is sent until you choose');
    expect(out).toContain('Install ID:    none');
    expect(out).toContain(SHOW_COMMAND);
    expect(out).toContain('preflight usage-reports enable');
  });

  it('status names an ignored setting that asked to turn reports on', async () => {
    process.env.NEW_RELIC_AI_USAGE_REPORTS = 'true';
    const { code, out } = await run(['status']);
    expect(code).toBe(0);
    expect(out).toContain('not set: nothing is sent until you choose');
    expect(out).toContain('Ignored:       NEW_RELIC_AI_USAGE_REPORTS=true');
  });

  it('enable needs a terminal, so a shell tool without one cannot turn reports on', async () => {
    setTty(undefined);
    const { code, out } = await run(['enable']);
    expect(code).toBe(1);
    expect(out).toContain('needs a terminal');
    expect(mockSelect).not.toHaveBeenCalled();
    expect(readConsent(dir).answer).toBeNull();
  });

  it('enable asks in a terminal and records the answer', async () => {
    setTty(true);
    mockSelect.mockResolvedValueOnce('yes');
    const { code, out } = await run(['enable']);
    expect(code).toBe(0);
    expect(out).toContain(SHOW_COMMAND);
    expect(readConsent(dir)).toMatchObject({ answer: 'yes', answerSurface: 'cli_enable' });
  });

  it("enable doesn't ask when another setting decides it", async () => {
    setTty(true);
    process.env.DO_NOT_TRACK = '1';
    const { code, out } = await run(['enable']);
    expect(code).toBe(1);
    expect(out).toContain('Change that setting first');
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('show prints the next start report and that nothing has been sent', async () => {
    const { code, out } = await run(['show']);
    expect(code).toBe(0);
    expect(out).toContain('Start report');
    expect(out).toContain(EVENTS.install);
    expect(out).toContain('Sent: nothing yet');
  });

  it('reset-id replaces the install ID, and only when there is one', async () => {
    expect((await run(['reset-id'])).out).toContain('No install ID to reset');
    recordAnswer(dir, 'yes', 'cli_enable');
    const before = readInstallId(dir);
    const { code, out } = await run(['reset-id']);
    expect(code).toBe(0);
    expect(readInstallId(dir)).not.toBe(before);
    expect(out).toContain(`New install ID: ${readInstallId(dir)}`);
  });
});

describe('askUsageReportsInWizard', () => {
  const print = jest.fn();

  it('records the answer under the configured storage path', async () => {
    setTty(true);
    const custom = join(home, 'custom-storage');
    mockSelect.mockResolvedValueOnce('no');
    await askUsageReportsInWizard({
      highSecurity: false,
      configValue: undefined,
      storagePath: custom,
      print,
    });
    expect(readConsent(usageReportsDir(custom)).answer).toBe('no');
    expect(readConsent(dir).answer).toBeNull();
  });

  it("doesn't ask when highSecurity decides it", async () => {
    setTty(true);
    print.mockClear();
    await askUsageReportsInWizard({
      highSecurity: true,
      configValue: undefined,
      storagePath: undefined,
      print,
    });
    expect(mockSelect).not.toHaveBeenCalled();
    expect(print).toHaveBeenCalledWith(expect.stringContaining('Usage reports: off'));
  });
});

describe('PRIVACY.md', () => {
  // PRIVACY.md promises to list every field a report can carry; this keeps it true.
  const privacy = readFileSync(join(__dirname, '..', '..', 'PRIVACY.md'), 'utf-8');

  it('lists exactly the events and fields the code can send', () => {
    const rows = privacy
      .split('\n')
      .filter((line) => /^\| `preflight\//.test(line))
      .map((line) => line.split('|').map((cell) => cell.trim()));
    const documented = Object.fromEntries(
      rows.map(([, event, fields]) => [
        event?.replace(/`/g, ''),
        // Field names are the code spans outside parentheses; spans inside are example values.
        [...(fields ?? '').replace(/\([^)]*\)/g, '').matchAll(/`([^`]+)`/g)]
          .map((m) => m[1])
          .sort(),
      ]),
    );
    const inCode = Object.fromEntries(
      Object.entries(EVENT_PROPERTIES).map(([event, props]) => [event, Object.keys(props).sort()]),
    );
    expect(documented).toEqual(inCode);
  });
});

describe('what the prompts show', () => {
  it('lists every line of the report, what is never sent, and where to check', () => {
    const text = terminalSummary('1.2.3');
    for (const line of REPORT_SUMMARY) expect(text).toContain(line);
    expect(text).toContain(NEVER_SENT);
    expect(text).toContain(
      'https://github.com/newrelic-experimental/preflight/blob/v1.2.3/PRIVACY.md#usage-reports-opt-in',
    );
    expect(text).toContain(SHOW_COMMAND);
  });

  it('has one summary line per event, plus the install ID', () => {
    expect(REPORT_SUMMARY).toHaveLength(Object.keys(EVENT_PROPERTIES).length + 1);
  });

  it('points to the show command once someone says yes', () => {
    expect(ANSWER_MESSAGES.yes).toContain(SHOW_COMMAND);
  });
});

describe('buildPreview', () => {
  it('shows the next start report, queued days and recent sends', async () => {
    recordAnswer(dir, 'yes', 'cli_enable');
    const counters = new UsageCounters(dir, identity().sessionId, false);
    counters.recordToolCall('nr_observe_health');
    counters.flush();
    await runReportTick(
      dir,
      makeSender(async () => ({ ok: true, status: 200 })),
      makeInputs(),
      identity(),
    );

    const preview = buildPreview(dir, makeInputs());
    expect(preview.start.map((e) => e.event)).toContain(EVENTS.install);
    expect(preview.start[0]?.anonymousId).toBe(readInstallId(dir));
    expect(preview.queued).toHaveLength(1);
    expect(preview.queued[0]).toMatchObject({ today: true });
    expect(preview.queued[0]?.events.map((e) => e.event)).toContain(EVENTS.tool);
    expect(preview.sentTotal).toBeGreaterThan(0);
    expect(preview.sent.at(-1)?.event.event).toBeDefined();
  });

  it('shows a placeholder install ID before reports are turned on', () => {
    const preview = buildPreview(dir, makeInputs());
    expect(preview.start[0]?.anonymousId).toBe('<created when usage reports are turned on>');
    expect(preview).toMatchObject({ queued: [], sent: [], sentTotal: 0 });
  });
});
