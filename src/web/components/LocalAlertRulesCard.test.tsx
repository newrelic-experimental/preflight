import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import type { AlertRulesResponse, LocalAlertRuleView } from '../api/client';
import { LocalAlertRulesCard } from './LocalAlertRulesCard';

const DAILY: LocalAlertRuleView = {
  id: 'daily-cost',
  name: 'Daily cost high',
  type: 'cost.window',
  severity: 'critical',
  enabled: true,
  firing: true,
  threshold: 25,
  operator: 'above',
  deduplicateSeconds: 300,
  channels: ['banner', 'os'],
  windowSeconds: 3600,
  costPeriod: 'today',
};

const EFFICIENCY: LocalAlertRuleView = {
  id: 'eff',
  name: 'Efficiency low',
  type: 'efficiency.below',
  severity: 'warning',
  enabled: false,
  firing: false,
  threshold: 0.5,
  operator: 'below',
  deduplicateSeconds: 300,
  channels: ['banner'],
  windowSeconds: 600,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Server {
  posts: Array<{ revision: string; rules: LocalAlertRuleView[] }>;
}

function renderCard(
  initial: AlertRulesResponse | null,
  post: (body: { revision: string; rules: LocalAlertRuleView[] }) => Response = () =>
    json({ ok: true, revision: 'r2' }),
): Server {
  const server: Server = { posts: [] };
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Server['posts'][number];
      server.posts.push(body);
      return post(body);
    }
    return initial === null ? json({ error: 'not_found' }, 404) : json(initial);
  }) as typeof fetch;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
  render(
    <QueryClientProvider client={qc}>
      <LocalAlertRulesCard />
    </QueryClientProvider>,
  );
  return server;
}

const CLEAN_FILE = { revision: 'r1', invalid: [], unparseable: false };

describe('LocalAlertRulesCard', () => {
  it('lists each rule with its threshold, channels and firing/disabled state', async () => {
    renderCard({ rules: [DAILY, EFFICIENCY], file: CLEAN_FILE });
    const rows = await screen.findAllByTestId('local-alert-rule');
    expect(rows).toHaveLength(2);
    // A cost rule compares the spend for its period, so it names the period
    // rather than a window the engine never reads.
    expect(within(rows[0]!).getByText('> 25 today')).toBeInTheDocument();
    expect(screen.queryByText(/3600s/)).toBeNull();
    expect(within(rows[0]!).getByText('banner, os')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('firing')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('disabled')).toBeInTheDocument();
  });

  it('describes a latency rule by its percentile and tool', async () => {
    renderCard({
      rules: [
        {
          ...DAILY,
          id: 'lat',
          type: 'latency.percentile',
          threshold: 5000,
          percentile: 99,
          tool: 'Bash',
          windowSeconds: undefined,
        },
      ],
      file: CLEAN_FILE,
    });
    expect(await screen.findByText('Bash p99 > 5000')).toBeInTheDocument();
  });

  it('offers no window field for a cost rule but keeps its value when saving', async () => {
    const server = renderCard({ rules: [DAILY], file: CLEAN_FILE });
    const row = (await screen.findAllByTestId('local-alert-rule'))[0]!;
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    expect(screen.queryByText('Window (s)')).toBeNull();
    fireEvent.click(screen.getByLabelText('Enable Daily cost high'));
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    expect(server.posts[0]!.rules[0]).toMatchObject({ windowSeconds: 3600 });
  });

  it('says local alerts are off when the route is not found', async () => {
    renderCard(null);
    expect(await screen.findByText(/Local alerts are off/)).toBeInTheDocument();
  });

  it('is read-only, and names the problem, when rules.json holds an invalid rule', async () => {
    renderCard({
      rules: [DAILY],
      file: { revision: 'r1', invalid: ['type: Invalid discriminator value'], unparseable: false },
    });
    expect(await screen.findByText(/failed validation/)).toBeInTheDocument();
    expect(screen.getByText('type: Invalid discriminator value')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add rule' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('is read-only when rules.json is not valid JSON', async () => {
    renderCard({ rules: [], file: { revision: 'r1', invalid: [], unparseable: true } });
    expect(await screen.findByText(/not valid JSON/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add rule' })).toBeNull();
  });

  it('is read-only when the server has no rules file to edit', async () => {
    renderCard({ rules: [DAILY] });
    await screen.findAllByTestId('local-alert-rule');
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('edits a threshold and saves the whole list against the revision it started from', async () => {
    const server = renderCard({ rules: [DAILY, EFFICIENCY], file: CLEAN_FILE });
    const row = (await screen.findAllByTestId('local-alert-rule'))[0]!;
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Threshold'), { target: { value: '40' } });
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    const [post] = server.posts;
    expect(post!.revision).toBe('r1');
    expect(post!.rules).toHaveLength(2);
    expect(post!.rules[0]).toMatchObject({ id: 'daily-cost', threshold: 40, costPeriod: 'today' });
    expect(post!.rules[0]).not.toHaveProperty('firing');
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull());
  });

  it('toggles a rule off, deletes another, and discards without saving', async () => {
    const server = renderCard({ rules: [DAILY, EFFICIENCY], file: CLEAN_FILE });
    await screen.findAllByTestId('local-alert-rule');
    fireEvent.click(screen.getByLabelText('Enable Daily cost high'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Efficiency low' }));
    expect(screen.getAllByTestId('local-alert-rule')).toHaveLength(1);
    expect(screen.getByText('disabled')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.getAllByTestId('local-alert-rule')).toHaveLength(2));
    expect(server.posts).toHaveLength(0);
  });

  it('adds a rule of the chosen type with defaults and a unique id', async () => {
    const server = renderCard({ rules: [], file: CLEAN_FILE });
    await screen.findByText(/no rules are loaded/);
    fireEvent.change(screen.getByLabelText('New rule type'), { target: { value: 'budget.daily' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    const ids = server.posts[0]!.rules.map((r) => r.id);
    expect(ids).toEqual(['budget-daily-1', 'budget-daily-2']);
    expect(server.posts[0]!.rules[0]).toMatchObject({
      type: 'budget.daily',
      enabled: true,
      threshold: 80,
      channels: ['banner'],
    });
  });

  it('sends an emptied threshold as null, never as 0', async () => {
    const server = renderCard({ rules: [DAILY], file: CLEAN_FILE });
    const row = (await screen.findAllByTestId('local-alert-rule'))[0]!;
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Threshold'), { target: { value: '' } });
    expect(screen.getByLabelText('Threshold')).toHaveValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(server.posts).toHaveLength(1));
    expect(server.posts[0]!.rules[0]!.threshold).toBeNull();
  });

  it('shows the server field errors and keeps the draft when a save is rejected', async () => {
    renderCard({ rules: [DAILY], file: CLEAN_FILE }, () =>
      json({ error: 'validation_failed', errors: ['rules[0].threshold: Required'] }, 400),
    );
    const row = (await screen.findAllByTestId('local-alert-rule'))[0]!;
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Threshold'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    expect(await screen.findByText('rules[0].threshold: Required')).toBeInTheDocument();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('explains a stale revision and keeps the draft', async () => {
    renderCard({ rules: [DAILY], file: CLEAN_FILE }, () => json({ error: 'stale_revision' }, 409));
    await screen.findAllByTestId('local-alert-rule');
    fireEvent.click(screen.getByLabelText('Enable Daily cost high'));
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));
    expect(await screen.findByText(/changed on disk/)).toBeInTheDocument();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });
});
