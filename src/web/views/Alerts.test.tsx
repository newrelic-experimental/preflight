import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { Alerts } from './Alerts';

const DEFAULT_BUDGET = {
  session: { budgetUsd: null, spentUsd: 0, pctUsed: null, exceeded: false },
  daily: { budgetUsd: null, spentUsd: 0, pctUsed: null, exceeded: false },
  weekly: { budgetUsd: null, spentUsd: 0, pctUsed: null, exceeded: false },
  alerts: [],
};

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function renderAlerts(
  initialSettings: {
    digestWebhookUrl: string | null;
    alerts: { personal: Record<string, number> };
  },
  rules: unknown[] | null = [],
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
  let settings = initialSettings;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === '/api/budget') return jsonResponse(DEFAULT_BUDGET);
    if (url === '/api/alerts/rules') {
      return rules === null
        ? new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
        : jsonResponse(rules);
    }
    if (url === '/api/settings' && (!init || init.method === undefined)) {
      return jsonResponse(settings);
    }
    if (url === '/api/settings' && init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
      settings = { ...settings, ...patch } as typeof settings;
      return jsonResponse({ ok: true, restartRequired: false });
    }
    return jsonResponse({});
  }) as typeof fetch;
  return render(
    <QueryClientProvider client={qc}>
      <Alerts />
    </QueryClientProvider>,
  );
}

const BASE_SETTINGS = {
  digestWebhookUrl: 'https://hooks.slack.com/services/original',
  alerts: {
    personal: {
      dailyCostUsd: 10,
      sessionCostUsd: 5,
      efficiencyScoreMin: 0.5,
      stuckLoopCountMax: 3,
      antiPatternCountMax: 5,
    },
  },
};

describe('Alerts view', () => {
  it('shows no digest schedule input, since nothing reads a schedule', async () => {
    renderAlerts(BASE_SETTINGS);
    await screen.findByPlaceholderText('https://hooks.slack.com/...');
    expect(screen.queryByText(/Schedule/)).toBeNull();
    expect(screen.queryByDisplayValue('0 9 * * 1')).toBeNull();
  });

  it('does not claim these thresholds feed a local alert engine or need a server restart', async () => {
    renderAlerts(BASE_SETTINGS);
    await waitFor(() => expect(screen.getByText(/Alert Thresholds/)).toBeInTheDocument());
    expect(screen.queryByText(/local alert engine/i)).toBeNull();
    expect(screen.queryByText(/require a server restart/i)).toBeNull();
  });

  it('resets the webhook input to server truth after clicking Unsubscribe', async () => {
    renderAlerts(BASE_SETTINGS);
    const input = await screen.findByPlaceholderText('https://hooks.slack.com/...');
    fireEvent.change(input, { target: { value: 'https://hooks.slack.com/unsaved-edit' } });
    expect(input).toHaveValue('https://hooks.slack.com/unsaved-edit');

    const unsubscribeButton = screen.getByRole('button', { name: 'Unsubscribe' });
    fireEvent.click(unsubscribeButton);

    await waitFor(() => expect(screen.getByText('Not configured')).toBeInTheDocument());
    expect(input).toHaveValue('');
  });

  it('shows no override notice when the file value is the one in use', async () => {
    renderAlerts({ ...BASE_SETTINGS, digestWebhookUrlSource: 'file' } as typeof BASE_SETTINGS);
    await screen.findByText('Configured');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it.each([
    ['env', /NEW_RELIC_AI_DIGEST_WEBHOOK_URL environment variable/],
    ['command', /digestWebhookUrlCommand/],
  ] as const)('shows a notice when %s overrides the file value', async (source, label) => {
    renderAlerts({
      ...BASE_SETTINGS,
      digestWebhookUrlSource: source,
    } as typeof BASE_SETTINGS);
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent(label);
    expect(note).toHaveTextContent(/Saving a URL here is refused until you remove that source/);
  });

  it('counts an env-supplied URL as configured and allows sending when the file has none', async () => {
    renderAlerts({
      ...BASE_SETTINGS,
      digestWebhookUrl: null,
      digestWebhookUrlSource: 'env',
    } as unknown as typeof BASE_SETTINGS);
    expect(await screen.findByText('Configured')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send test now' })).toBeEnabled();
  });

  it('saves an edited threshold and shows the "Saved" confirmation', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
    const patchBodies: unknown[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url === '/api/budget') return jsonResponse(DEFAULT_BUDGET);
      if (url === '/api/settings' && init?.method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ ok: true, restartRequired: false });
      }
      if (url === '/api/settings') return jsonResponse(BASE_SETTINGS);
      return jsonResponse({});
    }) as typeof fetch;

    render(
      <QueryClientProvider client={qc}>
        <Alerts />
      </QueryClientProvider>,
    );

    const label = await screen.findByText('Daily cost ($)');
    const input = label.closest('div')!.querySelector('input')!;
    fireEvent.change(input, { target: { value: '42' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save thresholds' }));

    await waitFor(() => expect(patchBodies).toHaveLength(1));
    expect(patchBodies[0]).toEqual({ alerts: { personal: { dailyCostUsd: 42 } } });

    expect(await screen.findByText(/Saved\. Run `npm run deploy:alerts`/)).toBeInTheDocument();
  });
});

describe('Alerts view — Recent Warnings', () => {
  it('renders pct/period/spent values from budget.alerts', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
    const budgetWithAlert = {
      ...DEFAULT_BUDGET,
      alerts: [
        {
          thresholdPct: 80,
          period: 'daily',
          spentUsd: 8,
          budgetUsd: 10,
          timestamp: Date.now(),
        },
      ],
    };
    globalThis.fetch = (async (url: string) => {
      if (url === '/api/budget') return jsonResponse(budgetWithAlert);
      if (url === '/api/settings') return jsonResponse(BASE_SETTINGS);
      return jsonResponse({});
    }) as typeof fetch;

    render(
      <QueryClientProvider client={qc}>
        <Alerts />
      </QueryClientProvider>,
    );

    const warningsHeading = await screen.findByText('Recent Warnings');
    const warningsSection = warningsHeading.closest('div')!.parentElement as HTMLElement;
    expect(within(warningsSection).getByText('80%')).toBeInTheDocument();
    expect(within(warningsSection).getByText('daily')).toBeInTheDocument();
    expect(within(warningsSection).getByText(/\$8\.00 \/ \$10\.00/)).toBeInTheDocument();
  });
});

describe('Alerts view — error and loading states', () => {
  it('shows an error message when the budget query fails', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
    globalThis.fetch = (async (url: string) => {
      if (url === '/api/budget') return new Response('Internal Server Error', { status: 503 });
      if (url === '/api/settings') return jsonResponse(BASE_SETTINGS);
      return jsonResponse({});
    }) as typeof fetch;

    render(
      <QueryClientProvider client={qc}>
        <Alerts />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText(/Error loading budget status/)).toBeInTheDocument(),
    );
  });

  it('shows a loading spinner on the Slack Digest card while settings are pending', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
    const settingsBox: { current: (() => void) | null } = { current: null };
    globalThis.fetch = (async (url: string) => {
      if (url === '/api/budget') return jsonResponse(DEFAULT_BUDGET);
      if (url === '/api/settings') {
        return new Promise<Response>((resolve) => {
          settingsBox.current = () => resolve(jsonResponse(BASE_SETTINGS));
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    render(
      <QueryClientProvider client={qc}>
        <Alerts />
      </QueryClientProvider>,
    );

    const heading = await screen.findByText('Slack Digest');
    const card = heading.closest('.glass-card');
    expect(card).not.toBeNull();
    // Scoped to the Slack Digest card specifically — the Alert Thresholds card
    // above it also renders a "Loading..." node while its own query is pending,
    // so an unscoped screen-wide query can't distinguish "this card's spinner
    // exists" from "some other card's pre-existing spinner rendered."
    expect(within(card as HTMLElement).getByText('Loading...')).toBeInTheDocument();

    settingsBox.current?.();
  });
});

describe('Alerts view — digest preview', () => {
  it('Preview digest opens the dialog and POSTs nothing', async () => {
    renderAlerts({ ...BASE_SETTINGS, digestWebhookUrlSource: 'file' } as typeof BASE_SETTINGS);
    const posts: string[] = [];
    const fetchForPreview = globalThis.fetch;
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(url);
      return fetchForPreview(url, init);
    }) as typeof fetch;
    fireEvent.click(await screen.findByRole('button', { name: 'Preview digest' }));
    expect(await screen.findByRole('dialog', { name: 'Digest preview' })).toBeTruthy();
    await screen.findByText(/Could not load the preview|Week /);
    expect(posts).toEqual([]);
  });

  it('lists each loaded local alert rule with its threshold and firing state', async () => {
    renderAlerts(BASE_SETTINGS, [
      {
        id: 'daily-cost',
        name: 'Daily cost high',
        type: 'cost.window',
        severity: 'critical',
        enabled: true,
        firing: true,
        threshold: 25,
        operator: 'above',
        channels: ['banner', 'os'],
        windowSeconds: 3600,
        costPeriod: 'today',
      },
      {
        id: 'eff',
        name: 'Efficiency low',
        type: 'efficiency.below',
        severity: 'warning',
        enabled: false,
        firing: false,
        threshold: 0.5,
        operator: 'below',
        channels: ['banner'],
        windowSeconds: 600,
      },
      {
        id: 'weekly-cost',
        name: 'Weekly cost high',
        type: 'cost.window',
        severity: 'warning',
        enabled: true,
        firing: false,
        threshold: 100,
        operator: 'above',
        channels: ['banner'],
        windowSeconds: 3600,
        costPeriod: 'week',
      },
      {
        id: 'bash-latency',
        name: 'Bash latency',
        type: 'latency.percentile',
        severity: 'info',
        enabled: true,
        firing: false,
        threshold: 5000,
        operator: 'above',
        channels: ['banner'],
        percentile: 99,
        tool: 'Bash',
      },
    ]);
    const rows = await screen.findAllByTestId('local-alert-rule');
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText('Daily cost high')).toBeInTheDocument();
    // A cost rule compares the spend for its period, so it names the period
    // rather than a window the engine never reads.
    expect(within(rows[0]!).getByText('> 25 today')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('> 100 this week')).toBeInTheDocument();
    expect(screen.queryByText(/3600s/)).toBeNull();
    expect(within(rows[3]!).getByText('Bash p99 > 5000')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('banner, os')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('firing')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('< 0.5 over 600s')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('disabled')).toBeInTheDocument();
    expect(within(rows[1]!).queryByText('firing')).toBeNull();
  });

  it('says local alerts are off when the rules route is not found', async () => {
    renderAlerts(BASE_SETTINGS, null);
    expect(await screen.findByText(/Local alerts are off/)).toBeInTheDocument();
  });

  it('says no rules are loaded when the engine has none', async () => {
    renderAlerts(BASE_SETTINGS, []);
    expect(await screen.findByText(/no rules are loaded/)).toBeInTheDocument();
  });
});
