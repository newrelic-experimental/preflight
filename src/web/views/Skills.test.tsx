import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SkillDetail, SkillRow, SkillsAggregate } from '../api/client';
import { Skills } from './Skills';

const NONE = { succeeded: 0, partial: 0, failed: 0, unknown: 0 };

function makeRow(overrides: Partial<SkillRow> = {}): SkillRow {
  return {
    skillName: 'deploy',
    runs: 4,
    openRuns: 0,
    costUsd: 0.8,
    costPerRunUsd: 0.2,
    toolCallCount: 20,
    errorCount: 1,
    outcomes: {
      reported: { ...NONE, succeeded: 1 },
      inferred: { ...NONE, succeeded: 2, failed: 1 },
    },
    lastRunAt: Date.now() - 60_000,
    sessionCount: 2,
    origin: 'repo',
    owner: null,
    ...overrides,
  };
}

const AGGREGATE: SkillsAggregate = {
  windowDays: 30,
  sessionCount: 8,
  totalRuns: 4,
  openRuns: 0,
  skills: [makeRow()],
};

const DETAIL: SkillDetail = {
  windowDays: 30,
  skill: makeRow(),
  versions: [
    { ...makeRow(), hash: 'abcdef0123456789' },
    { ...makeRow({ runs: 1 }), hash: null },
  ],
  runs: [
    {
      runId: 'run-1',
      sessionId: 'session-aaaa-bbbb',
      skillName: 'deploy',
      source: 'slash',
      startedAt: Date.now() - 120_000,
      endedAt: Date.now() - 60_000,
      toolCallCount: 5,
      errorCount: 0,
      costUsd: 0.2,
      inputTokens: 100,
      outputTokens: 50,
      outcome: 'succeeded',
      outcomeSource: 'reported',
      inferredOutcome: 'partial',
    },
  ],
  openRuns: [],
};

/** The detail for one skill and window, its first version's hash naming both. */
function detailFor(name: string, days: number): SkillDetail {
  const [first, ...rest] = DETAIL.versions;
  return {
    ...DETAIL,
    windowDays: days,
    versions: [{ ...first, hash: `${name}-${days}d` }, ...rest],
  };
}

/**
 * Answers each request for its own window and skill, so a view that ignored either would
 * show it. `hold` returns a promise a response for that window waits on.
 */
function renderSkills(
  aggregate: (days: number) => SkillsAggregate = () => AGGREGATE,
  hold?: (days: number) => Promise<void> | undefined,
  detail: (name: string, days: number) => SkillDetail = detailFor,
) {
  const requests: string[] = [];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const params = new URL(url, 'http://localhost').searchParams;
    const days = Number(params.get('days'));
    const skill = params.get('skill');
    await hold?.(days);
    const body = skill !== null ? detail(skill, days) : aggregate(days);
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  render(
    <QueryClientProvider client={qc}>
      <Skills />
    </QueryClientProvider>,
  );
  return requests;
}

describe('Skills', () => {
  beforeEach(() => window.history.replaceState(null, '', '/skills'));

  it('explains when runs appear when the window has none', async () => {
    renderSkills((days) => ({
      windowDays: days,
      sessionCount: 3,
      totalRuns: 0,
      openRuns: 0,
      skills: [],
    }));
    expect(await screen.findByText('No skill runs in the last 30 days.')).toBeInTheDocument();
    expect(screen.getByText(/in progress until its outcome is known/)).toBeInTheDocument();
  });

  it('lists runs in progress first, Running while the agent works, then Awaiting outcome', async () => {
    const name = 'pf-verify';
    window.history.replaceState(null, '', `/skills?skill=${name}&days=7`);
    const row = makeRow({ skillName: name, runs: 0, openRuns: 2, costPerRunUsd: null });
    const live = {
      runId: 'live',
      sessionId: 'session-cccc-dddd',
      skillName: name,
      source: 'tool' as const,
      startedAt: Date.now() - 5 * 60_000,
      lastActivityAt: Date.now(),
      toolCallCount: 3,
      errorCount: 1,
      costUsd: 0.42,
      inputTokens: 100,
      outputTokens: 50,
    };
    const aggregate = { windowDays: 7, sessionCount: 1, totalRuns: 0, openRuns: 2, skills: [row] };
    renderSkills(
      () => aggregate,
      undefined,
      () => ({
        ...DETAIL,
        skill: row,
        openRuns: [live, { ...live, runId: 'stopped', stopped: true as const }],
      }),
    );
    const table = await screen.findByRole('table', { name: 'Skills' });
    expect(screen.queryByText(/No skill runs/)).toBeNull();
    expect(screen.getByText(/^0 finished · 2 in progress · 1 session/)).toBeInTheDocument();
    const skill = within(table).getByRole('button', { name }).closest('tr')!;
    expect(skill).toHaveTextContent('0 finished · 2 in progress');
    const runs = await screen.findByRole('table', { name: 'Runs' });
    const [, first, second, finished] = within(runs).getAllByRole('row');
    expect(first).toHaveTextContent('Not yet (started 5m ago)');
    expect(first).toHaveTextContent('Running');
    expect(first).toHaveTextContent('$0.42');
    expect(second).toHaveTextContent('Awaiting outcome');
    expect(finished).toHaveTextContent('succeeded (reported)');
  });

  it('shows runs, adoption, cost per run and outcomes split by source', async () => {
    renderSkills();
    const table = await screen.findByRole('table', { name: 'Skills' });
    const row = within(table).getByRole('button', { name: 'deploy' }).closest('tr')!;
    expect(row).toHaveTextContent('2 of 8 (25%)');
    expect(row).toHaveTextContent('$0.20');
    expect(within(row).getByRole('img', { name: 'Reported: 1 succeeded' })).toBeInTheDocument();
    expect(
      within(row).getByRole('img', { name: 'Inferred: 2 succeeded, 1 failed' }),
    ).toBeInTheDocument();
  });

  it("shows each skill's owner in its own column, empty when it has none", async () => {
    renderSkills(() => ({
      ...AGGREGATE,
      skills: [makeRow({ owner: 'Ada Lovelace' }), makeRow({ skillName: 'review' })],
    }));
    const table = await screen.findByRole('table', { name: 'Skills' });
    const ownerColumn = within(table)
      .getAllByRole('columnheader')
      .findIndex((th) => th.textContent === 'Owner');
    const ownerOf = (name: string): string | null =>
      within(table).getByRole('button', { name }).closest('tr')!.querySelectorAll('td')[ownerColumn]
        .textContent;
    expect(ownerColumn).toBe(1);
    expect(ownerOf('deploy')).toBe('Ada Lovelace');
    expect(ownerOf('review')).toBe('');
  });

  it("shows the skill's owner on its detail view", async () => {
    renderSkills(
      () => AGGREGATE,
      undefined,
      (name, days) => ({ ...detailFor(name, days), skill: makeRow({ owner: 'Ada Lovelace' }) }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'deploy' }));
    await screen.findByRole('table', { name: 'Versions' });
    expect(screen.getByText('Owner: Ada Lovelace')).toBeInTheDocument();
  });

  it('shows no owner on the detail view of a skill without one', async () => {
    renderSkills();
    await userEvent.click(await screen.findByRole('button', { name: 'deploy' }));
    await screen.findByRole('table', { name: 'Versions' });
    expect(screen.queryByText(/^Owner:/)).toBeNull();
  });

  it('marks the old window busy until the chosen one answers, then shows it', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const requests = renderSkills(
      (days) =>
        days === 7
          ? { windowDays: 7, sessionCount: 1, totalRuns: 0, openRuns: 0, skills: [] }
          : AGGREGATE,
      (days) => (days === 7 ? gate : undefined),
    );
    const table = await screen.findByRole('table', { name: 'Skills' });
    await userEvent.click(screen.getByRole('tab', { name: '7d' }));
    await waitFor(() => expect(table.closest('[aria-busy]')).toHaveAttribute('aria-busy', 'true'));
    release();
    expect(await screen.findByText('No skill runs in the last 7 days.')).toBeInTheDocument();
    expect(requests).toEqual(['/api/skills?days=30', '/api/skills?days=7']);
  });

  it('asks for each skill and window the drill-down shows', async () => {
    const requests = renderSkills(() => ({
      ...AGGREGATE,
      skills: [makeRow(), makeRow({ skillName: 'review' })],
    }));
    await userEvent.click(await screen.findByRole('button', { name: 'deploy' }));
    expect(await screen.findByText('deploy-30d')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'review' }));
    expect(await screen.findByText('review-30d')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: '7d' }));
    expect(await screen.findByText('review-7d')).toBeInTheDocument();
    expect(requests).toContain('/api/skills?days=7&skill=review');
  });

  it('encodes the skill name in the detail request', async () => {
    const name = 'a b/c&d';
    const requests = renderSkills(() => ({ ...AGGREGATE, skills: [makeRow({ skillName: name })] }));
    await userEvent.click(await screen.findByRole('button', { name }));
    await screen.findByRole('table', { name: 'Versions' });
    expect(requests).toContain('/api/skills?days=30&skill=a%20b%2Fc%26d');
  });

  it('drills into a skill by version and newest runs', async () => {
    const requests = renderSkills();
    await userEvent.click(await screen.findByRole('button', { name: 'deploy' }));
    const versions = await screen.findByRole('table', { name: 'Versions' });
    expect(requests).toContain('/api/skills?days=30&skill=deploy');
    expect(within(versions).getByText('deploy-30d')).toBeInTheDocument();
    expect(within(versions).getByText('No file hash recorded')).toBeInTheDocument();
    const runs = screen.getByRole('table', { name: 'Runs' });
    expect(within(runs).getByText('Slash command')).toBeInTheDocument();
    expect(within(runs).getByText('(reported)')).toBeInTheDocument();
    expect(within(runs).getByText('(reported)').closest('td')).toHaveTextContent(
      'succeeded (reported) · inferred partial',
    );
    await userEvent.click(screen.getByRole('button', { name: 'deploy' }));
    expect(screen.queryByRole('table', { name: 'Versions' })).toBeNull();
  });

  it('opens the skill named in ?skill=, decoding the name', async () => {
    const name = 'team/review & fix';
    window.history.replaceState(null, '', `/skills?skill=${encodeURIComponent(name)}`);
    renderSkills(() => ({ ...AGGREGATE, skills: [makeRow({ skillName: name })] }));
    const versions = await screen.findByRole('table', { name: 'Versions' });
    expect(within(versions).getByTitle(`${name}-30d`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
  });

  it('writes the open skill to ?skill= and removes it on close', async () => {
    const name = 'team/review & fix';
    renderSkills(() => ({ ...AGGREGATE, skills: [makeRow({ skillName: name })] }));
    await userEvent.click(await screen.findByRole('button', { name }));
    expect(new URLSearchParams(window.location.search).get('skill')).toBe(name);
    await userEvent.click(screen.getByRole('button', { name }));
    expect(window.location.pathname).toBe('/skills');
    expect(window.location.search).toBe('');
    expect(screen.queryByRole('table', { name: 'Versions' })).toBeNull();
  });

  it('opens and closes a skill without adding history entries', async () => {
    const before = window.history.length;
    renderSkills();
    await userEvent.click(await screen.findByRole('button', { name: 'deploy' }));
    await screen.findByRole('table', { name: 'Versions' });
    await userEvent.click(screen.getByRole('button', { name: 'deploy' }));
    expect(window.location.search).toBe('');
    expect(window.history.length).toBe(before);
  });

  it('says a linked skill has no runs when the window has none of it', async () => {
    window.history.replaceState(null, '', '/skills?skill=gone');
    renderSkills(undefined, undefined, (_name, days) => ({
      windowDays: days,
      skill: null,
      versions: [],
      runs: [],
      openRuns: [],
    }));
    expect(
      await screen.findByText(
        'No runs of gone in the last 30 days. A run appears here once its session is next saved, in progress until its outcome is known.',
      ),
    ).toBeInTheDocument();
  });

  it('opens a linked skill whose name holds an escape sequence as written', async () => {
    const name = 'x%20y';
    window.history.replaceState(null, '', `/skills?skill=${encodeURIComponent(name)}`);
    const requests = renderSkills(() => ({ ...AGGREGATE, skills: [makeRow({ skillName: name })] }));
    await screen.findByRole('table', { name: 'Versions' });
    expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    expect(requests).toContain('/api/skills?days=30&skill=x%2520y');
  });

  it('says a linked skill has no runs when the window has no runs at all', async () => {
    window.history.replaceState(null, '', '/skills?skill=gone');
    renderSkills(
      (days) => ({ windowDays: days, sessionCount: 1, totalRuns: 0, openRuns: 0, skills: [] }),
      undefined,
      (_name, days) => ({ windowDays: days, skill: null, versions: [], runs: [], openRuns: [] }),
    );
    expect(await screen.findByText('No runs of gone in the last 30 days.')).toBeInTheDocument();
    expect(screen.getByText('No skill runs in the last 30 days.')).toBeInTheDocument();
    expect(
      screen.getAllByText(/A run appears here once its session is next saved/, { exact: false }),
    ).toHaveLength(1);
  });

  it('opens the window named in ?days=', async () => {
    window.history.replaceState(null, '', '/skills?skill=deploy&days=90');
    const requests = renderSkills();
    await screen.findByRole('table', { name: 'Versions' });
    expect(screen.getByRole('tab', { name: '90d' })).toHaveAttribute('aria-selected', 'true');
    expect(requests).toEqual(['/api/skills?days=90', '/api/skills?days=90&skill=deploy']);
  });

  it.each(['14', 'abc', ''])('falls back to 30 days when ?days= is %j', async (days) => {
    window.history.replaceState(null, '', `/skills?days=${days}`);
    const requests = renderSkills();
    await screen.findByRole('table', { name: 'Skills' });
    expect(screen.getByRole('tab', { name: '30d' })).toHaveAttribute('aria-selected', 'true');
    expect(requests).toEqual(['/api/skills?days=30']);
  });

  it('writes the window to ?days= without adding history entries, keeping ?skill=', async () => {
    const name = 'team/review & fix';
    window.history.replaceState(null, '', `/skills?skill=${encodeURIComponent(name)}`);
    const before = window.history.length;
    renderSkills(() => ({ ...AGGREGATE, skills: [makeRow({ skillName: name })] }));
    await screen.findByRole('table', { name: 'Versions' });
    await userEvent.click(screen.getByRole('tab', { name: '7d' }));
    let params = new URLSearchParams(window.location.search);
    expect(params.get('days')).toBe('7');
    expect(params.get('skill')).toBe(name);
    await userEvent.click(screen.getByRole('button', { name }));
    expect(window.location.search).toBe('?days=7');
    await userEvent.click(screen.getByRole('tab', { name: '30d' }));
    params = new URLSearchParams(window.location.search);
    expect(params.has('days')).toBe(false);
    expect(window.history.length).toBe(before);
  });

  it('offers a retry when the list fails to load', async () => {
    let failures = 1;
    renderSkills(undefined, () =>
      failures-- > 0 ? Promise.reject(new Error('offline')) : undefined,
    );
    expect(await screen.findByText('Error loading skills.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table', { name: 'Skills' })).toBeInTheDocument();
  });
});
