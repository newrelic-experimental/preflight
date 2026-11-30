import { useCallback, useState } from 'react';
import type { JSX } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'wouter';

import {
  digestSendStatus,
  fetchAlertRules,
  fetchBudget,
  fetchSettings,
  patchSettings,
  NotFoundError,
  postDigestSend,
  qk,
  type BudgetStatus,
  type BudgetPeriod,
  type LocalAlertRuleView,
} from '../api/client';
import type { SettingsPatch } from '../api/client';
import { DigestPreviewDialog } from '../components/DigestPreviewDialog';
import { EmptyState } from '../components/EmptyState';
import { Button, Card, Eyebrow, Pill, SectionHeader } from '../components/ui';
import { formatUsd } from '../lib/format';

interface PersonalThresholds {
  readonly dailyCostUsd: number;
  readonly sessionCostUsd: number;
  readonly efficiencyScoreMin: number;
  readonly stuckLoopCountMax: number;
  readonly antiPatternCountMax: number;
}

const WEBHOOK_OVERRIDE_LABELS = {
  env: 'the NEW_RELIC_AI_DIGEST_WEBHOOK_URL environment variable',
  command: 'digestWebhookUrlCommand',
} as const;

interface SettingsData {
  readonly digestWebhookUrl: string | null;
  readonly digestWebhookUrlSource?: 'env' | 'command' | 'file' | 'unset';
  readonly alerts: { readonly personal: PersonalThresholds };
}

function SpendBar({ pct, exceeded }: { pct: number | null; exceeded: boolean }) {
  const fill = pct ?? 0;
  const color = exceeded ? 'bg-accent-red' : fill >= 80 ? 'bg-accent-amber' : 'bg-accent-green';
  return (
    <div className="w-24 h-1.5 bg-surface-5 rounded-full overflow-hidden">
      <div
        className={`h-full rounded-full ${color}`}
        style={{ width: `${Math.min(fill, 100)}%` }}
      />
    </div>
  );
}

function PeriodRow({ label, p }: { label: string; p: BudgetPeriod }) {
  return (
    <div className="flex items-center gap-3 py-1.5">
      <span className="text-xs text-ink-muted w-20 shrink-0 capitalize">{label}</span>
      <SpendBar pct={p.pctUsed} exceeded={p.exceeded} />
      <span className="text-xs tabular-nums text-ink-base">
        {formatUsd(p.spentUsd)}
        {p.budgetUsd !== null ? ` / ${formatUsd(p.budgetUsd)}` : ''}
        {p.pctUsed !== null ? ` (${p.pctUsed.toFixed(0)}%)` : ''}
      </span>
      {p.exceeded && (
        <Pill tone="danger" size="sm">
          exceeded
        </Pill>
      )}
    </div>
  );
}

const OPERATOR_SYMBOL: Record<LocalAlertRuleView['operator'], string> = {
  above: '>',
  below: '<',
  above_or_equals: '≥',
  below_or_equals: '≤',
};

const COST_PERIOD_LABEL = { session: 'this session', today: 'today', week: 'this week' } as const;

// The part of a rule that decides when it fires. A cost rule compares the
// spend for its period and ignores windowSeconds; a latency rule compares one
// percentile, optionally of a single tool.
function describeCondition(rule: LocalAlertRuleView): string {
  const compare = `${OPERATOR_SYMBOL[rule.operator]} ${rule.threshold}`;
  if (rule.type === 'cost.window') {
    return `${compare} ${COST_PERIOD_LABEL[rule.costPeriod ?? 'session']}`;
  }
  if (rule.type === 'latency.percentile') {
    return `${rule.tool ? `${rule.tool} ` : ''}p${rule.percentile ?? 95} ${compare}`;
  }
  return rule.windowSeconds !== undefined ? `${compare} over ${rule.windowSeconds}s` : compare;
}

const SEVERITY_TONE = { info: 'info', warning: 'warning', critical: 'danger' } as const;

function RuleRow({ rule }: { rule: LocalAlertRuleView }) {
  return (
    <div className="flex items-center gap-3 py-1.5 flex-wrap" data-testid="local-alert-rule">
      <span className="text-xs text-ink-base w-48 shrink-0 truncate" title={rule.name}>
        {rule.name}
      </span>
      <span className="text-xs text-ink-muted font-mono w-36 shrink-0">{rule.type}</span>
      <span className="text-xs tabular-nums text-ink-base">{describeCondition(rule)}</span>
      <Pill tone={SEVERITY_TONE[rule.severity]} size="sm">
        {rule.severity}
      </Pill>
      <span className="text-xs text-ink-muted">{rule.channels.join(', ')}</span>
      {rule.firing && (
        <Pill tone="danger" size="sm">
          firing
        </Pill>
      )}
      {!rule.enabled && (
        <Pill tone="neutral" size="sm">
          disabled
        </Pill>
      )}
    </div>
  );
}

export function Alerts(): JSX.Element {
  const queryClient = useQueryClient();

  const budgetQ = useQuery<BudgetStatus>({
    queryKey: qk.budget,
    queryFn: ({ signal }) => fetchBudget(signal),
    refetchInterval: 10_000,
  });

  const rulesQ = useQuery<LocalAlertRuleView[] | null>({
    queryKey: qk.alertsRules,
    queryFn: async ({ signal }) => {
      try {
        return await fetchAlertRules(signal);
      } catch (err) {
        // No engine (cloud-only mode or alerts.enabled=false) answers 404.
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    },
    refetchInterval: 10_000,
  });

  const settingsQ = useQuery<SettingsData>({
    queryKey: qk.settings,
    queryFn: ({ signal }) => fetchSettings(signal),
  });

  const budget = budgetQ.data;
  const settings = settingsQ.data;
  const webhookSource = settings?.digestWebhookUrlSource;
  const webhookOverride =
    webhookSource === 'env' || webhookSource === 'command' ? webhookSource : null;
  const webhookConfigured = webhookOverride !== null || Boolean(settings?.digestWebhookUrl);

  // Personal threshold local state
  const [thresholds, setThresholds] = useState<Partial<PersonalThresholds>>({});
  const [thresholdSaved, setThresholdSaved] = useState(false);

  // Slack digest local state
  // undefined = untouched, null = user explicitly cleared, string = user typed a value
  const [webhookUrl, setWebhookUrl] = useState<string | null | undefined>(undefined);
  const [digestStatus, setDigestStatus] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const closePreview = useCallback(() => setPreviewOpen(false), []);

  const saveMutation = useMutation({
    mutationFn: (patch: SettingsPatch) => patchSettings(patch),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: qk.settings }),
  });

  const sendMutation = useMutation({
    mutationFn: () => postDigestSend(),
    onSuccess: (result) => {
      setDigestStatus(digestSendStatus(result));
      setTimeout(() => setDigestStatus(null), 4000);
    },
    onError: (err) => {
      setDigestStatus(`Error: ${String(err)}`);
    },
  });

  function saveThresholds() {
    if (Object.keys(thresholds).length === 0) return;
    saveMutation.mutate(
      { alerts: { personal: thresholds } },
      {
        onSuccess: () => {
          setThresholdSaved(true);
          setTimeout(() => setThresholdSaved(false), 3000);
        },
      },
    );
  }

  function saveWebhook() {
    const patch: SettingsPatch = {};
    // undefined = untouched (skip), null = cleared (remove), string = new URL (set)
    if (webhookUrl !== undefined) patch.digestWebhookUrl = webhookUrl;
    saveMutation.mutate(patch);
  }

  function thr(key: keyof PersonalThresholds): number {
    return thresholds[key] ?? settings?.alerts.personal[key] ?? 0;
  }

  function numInput(
    label: string,
    key: keyof PersonalThresholds,
    opts: { min?: number; max?: number; step?: number } = {},
  ) {
    return (
      <div className="flex items-center gap-3 py-1.5">
        <label className="text-xs text-ink-muted w-44 shrink-0">{label}</label>
        <input
          type="number"
          value={thr(key)}
          min={opts.min}
          max={opts.max}
          step={opts.step ?? 'any'}
          onChange={(e) => setThresholds((prev) => ({ ...prev, [key]: Number(e.target.value) }))}
          className="text-xs bg-surface-3 border border-border-subtle rounded-md px-2 py-1 w-24 focus:outline-none focus:border-accent-green text-ink-base"
        />
      </div>
    );
  }

  return (
    <section>
      <header className="mb-6">
        <h1 className="text-xl font-semibold gradient-text">Alerts</h1>
      </header>

      {/* Budget Status */}
      <Card padding="md" className="mb-4">
        <SectionHeader title="Budget Status" />
        {budgetQ.isLoading && <EmptyState icon="clock" variant="loading" title="Loading..." />}
        {budgetQ.isError && (
          <div className="text-accent-red text-xs">Error loading budget status.</div>
        )}
        {budget && (
          <>
            <PeriodRow label="session" p={budget.session} />
            <PeriodRow label="daily" p={budget.daily} />
            <PeriodRow label="weekly" p={budget.weekly} />

            {budget.alerts.length > 0 && (
              <div className="mt-3 border-t border-border-subtle pt-3">
                <Eyebrow className="mb-2">Recent Warnings</Eyebrow>
                <div className="flex flex-col gap-1">
                  {budget.alerts
                    .slice(-5)
                    .reverse()
                    .map((a, i) => (
                      <div key={i} className="text-xs text-ink-subtle flex gap-2">
                        <span className="text-accent-amber tabular-nums">{a.thresholdPct}%</span>
                        <span className="capitalize">{a.period}</span>
                        <span className="text-ink-muted tabular-nums">
                          {formatUsd(a.spentUsd)} / {formatUsd(a.budgetUsd)}
                        </span>
                        <span className="text-ink-muted ml-auto tabular-nums">
                          {new Date(a.timestamp).toLocaleTimeString(undefined, {
                            hour: 'numeric',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                    ))}
                </div>
              </div>
            )}

            {budget.alerts.length === 0 &&
              budget.session.budgetUsd === null &&
              budget.daily.budgetUsd === null &&
              budget.weekly.budgetUsd === null && (
                <p className="text-xs text-ink-muted mt-2">
                  No budget caps configured.{' '}
                  <Link
                    href="/settings"
                    className="text-accent-cyan hover:underline transition-colors duration-150"
                  >
                    Set limits in Settings
                  </Link>{' '}
                  to enable warnings.
                </p>
              )}
          </>
        )}
      </Card>

      {/* Local Alert Rules */}
      <Card padding="md" className="mb-4">
        <SectionHeader
          title="Local Alert Rules"
          subtitle="Rules Preflight is evaluating on this machine, read from alerts/rules.json in your storage folder. Edit that file to change them; changes load without a restart."
        />
        {rulesQ.isLoading && <EmptyState icon="clock" variant="loading" title="Loading..." />}
        {rulesQ.isError && (
          <div className="text-accent-red text-xs">Error loading local alert rules.</div>
        )}
        {rulesQ.data === null && (
          <p className="text-xs text-ink-muted">
            Local alerts are off. Set <code>alerts.enabled</code> to true in your config to turn
            them on.
          </p>
        )}
        {rulesQ.data && rulesQ.data.length === 0 && (
          <p className="text-xs text-ink-muted">
            Local alerts are on, but no rules are loaded. Add rules to alerts/rules.json, or run{' '}
            <code>preflight setup</code> to copy a starter set.
          </p>
        )}
        {rulesQ.data && rulesQ.data.length > 0 && (
          <div>
            {rulesQ.data.map((rule) => (
              <RuleRow key={rule.id} rule={rule} />
            ))}
          </div>
        )}
      </Card>

      {/* Alert Thresholds */}
      <Card padding="md" className="mb-4">
        <SectionHeader
          title="Alert Thresholds"
          subtitle="Thresholds used by the `deploy-alerts` CLI (`npm run deploy:alerts`) when templating cloud alert conditions. Have no effect on this dashboard or any running session."
        />

        {settingsQ.isLoading && <EmptyState icon="clock" variant="loading" title="Loading..." />}
        {settings && (
          <>
            {numInput('Daily cost ($)', 'dailyCostUsd', { min: 0, step: 0.1 })}
            {numInput('Session cost ($)', 'sessionCostUsd', { min: 0, step: 0.1 })}
            {numInput('Min efficiency score (0–1)', 'efficiencyScoreMin', {
              min: 0,
              max: 1,
              step: 0.05,
            })}
            {numInput('Max anti-patterns', 'antiPatternCountMax', { min: 0, step: 1 })}
            {numInput('Max stuck loops', 'stuckLoopCountMax', { min: 0, step: 1 })}

            <div className="mt-3 flex items-center gap-3">
              <Button
                variant="primary"
                size="md"
                onClick={saveThresholds}
                disabled={saveMutation.isPending || Object.keys(thresholds).length === 0}
                loading={saveMutation.isPending}
              >
                {saveMutation.isPending ? 'Saving…' : 'Save thresholds'}
              </Button>
              {thresholdSaved && (
                <span className="text-xs text-accent-amber">
                  Saved. Run `npm run deploy:alerts` to apply these to your cloud alert conditions.
                </span>
              )}
            </div>
          </>
        )}
      </Card>

      {/* Slack Digest */}
      <Card padding="md">
        <SectionHeader
          title="Slack Digest"
          subtitle="Weekly digest sent to a Slack incoming webhook. URL changes take effect immediately."
        />

        {settingsQ.isLoading && <EmptyState icon="clock" variant="loading" title="Loading..." />}
        {settings && (
          <>
            <div className="flex items-center gap-2 mb-3">
              <Pill tone={webhookConfigured ? 'success' : 'neutral'} size="sm">
                {webhookConfigured ? 'Configured' : 'Not configured'}
              </Pill>
            </div>

            {webhookOverride && (
              <p role="note" className="text-xs text-accent-amber mb-3">
                The webhook URL comes from {WEBHOOK_OVERRIDE_LABELS[webhookOverride]}, which
                outranks the one saved here. Saving a URL here is refused until you remove that
                source.
              </p>
            )}

            <div className="flex items-center gap-3 py-1.5">
              <label className="text-xs text-ink-muted w-28 shrink-0">Webhook URL</label>
              <input
                type="url"
                value={
                  webhookUrl !== undefined ? (webhookUrl ?? '') : (settings.digestWebhookUrl ?? '')
                }
                placeholder="https://hooks.slack.com/..."
                onChange={(e) => setWebhookUrl(e.target.value === '' ? null : e.target.value)}
                className="text-xs bg-surface-3 border border-border-subtle rounded-md px-2 py-1 w-72 focus:outline-none focus:border-accent-green text-ink-base placeholder:text-ink-muted"
              />
            </div>

            <div className="mt-3 flex items-center gap-3 flex-wrap">
              <Button
                variant="primary"
                size="md"
                onClick={saveWebhook}
                disabled={saveMutation.isPending}
                loading={saveMutation.isPending}
              >
                {saveMutation.isPending ? 'Saving…' : 'Save'}
              </Button>

              {settings.digestWebhookUrl && (
                <Button
                  variant="danger"
                  size="md"
                  onClick={() =>
                    saveMutation.mutate(
                      { digestWebhookUrl: null },
                      { onSuccess: () => setWebhookUrl(undefined) },
                    )
                  }
                  disabled={saveMutation.isPending}
                >
                  Unsubscribe
                </Button>
              )}

              <Button variant="secondary" size="md" onClick={() => setPreviewOpen(true)}>
                Preview digest
              </Button>

              <Button
                variant="secondary"
                size="md"
                onClick={() => sendMutation.mutate()}
                disabled={sendMutation.isPending || !webhookConfigured}
                loading={sendMutation.isPending}
              >
                {sendMutation.isPending ? 'Sending…' : 'Send test now'}
              </Button>

              {digestStatus && <span className="text-xs text-ink-subtle">{digestStatus}</span>}
            </div>
            {previewOpen && (
              <DigestPreviewDialog webhookConfigured={webhookConfigured} onClose={closePreview} />
            )}
          </>
        )}
      </Card>
    </section>
  );
}
