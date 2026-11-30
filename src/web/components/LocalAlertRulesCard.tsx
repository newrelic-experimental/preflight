import { useState } from 'react';
import type { JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  AlertRulesSaveError,
  NotFoundError,
  fetchAlertRules,
  qk,
  saveAlertRules,
  type AlertRulesResponse,
  type LocalAlertRuleType,
  type LocalAlertRuleView,
} from '../api/client';
import { EmptyState } from './EmptyState';
import { Button, Card, Pill, SectionHeader } from './ui';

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

const RULE_TYPES: readonly LocalAlertRuleType[] = [
  'cost.window',
  'efficiency.below',
  'antipattern.count',
  'latency.percentile',
  'budget.session',
  'budget.daily',
  'budget.weekly',
  'tool.failure',
];

const ANTI_PATTERN_TYPES = [
  'thrashing',
  're_reading',
  'stuck_loop',
  'blind_editing',
  'over_delegation',
];

const INPUT_CLASS =
  'text-xs bg-surface-3 border border-border-subtle rounded-md px-2 py-1 focus:outline-none focus:border-accent-green text-ink-base';

const SAVE_ERROR_COPY: Record<string, string> = {
  stale_revision:
    'rules.json changed on disk after you started editing. Discard your changes to load the current file.',
  file_not_editable:
    'rules.json cannot be rewritten safely right now. Fix it by hand, then reload this page.',
};

// An emptied number field becomes NaN, which serializes to null and is
// rejected by the server, rather than silently saving as 0.
function parseNumberInput(value: string): number {
  return value.trim() === '' ? Number.NaN : Number(value);
}

function numberInputValue(value: number): number | string {
  return Number.isNaN(value) ? '' : value;
}

function hasWindow(type: LocalAlertRuleType): boolean {
  return (
    type === 'cost.window' ||
    type === 'efficiency.below' ||
    type === 'antipattern.count' ||
    type === 'tool.failure'
  );
}

const DEFAULT_THRESHOLD: Record<LocalAlertRuleType, number> = {
  'cost.window': 10,
  'efficiency.below': 0.5,
  'antipattern.count': 3,
  'latency.percentile': 5000,
  'budget.session': 80,
  'budget.daily': 80,
  'budget.weekly': 80,
  'tool.failure': 3,
};

function newRule(
  type: LocalAlertRuleType,
  existing: readonly LocalAlertRuleView[],
): LocalAlertRuleView {
  const base = type.replace('.', '-');
  let n = 1;
  while (existing.some((r) => r.id === `${base}-${n}`)) n += 1;
  return {
    id: `${base}-${n}`,
    name: `New ${type} rule`,
    type,
    severity: 'warning',
    enabled: true,
    threshold: DEFAULT_THRESHOLD[type],
    operator: type === 'efficiency.below' ? 'below' : 'above',
    deduplicateSeconds: 300,
    channels: ['banner'],
    ...(hasWindow(type) ? { windowSeconds: type === 'efficiency.below' ? 600 : 3600 } : {}),
    ...(type === 'cost.window' ? { costPeriod: 'session' as const } : {}),
    ...(type === 'latency.percentile' ? { percentile: 95 as const } : {}),
    ...(type === 'tool.failure' ? { tool: '' } : {}),
  };
}

function Field({ label, children }: { label: string; children: JSX.Element }): JSX.Element {
  return (
    <label className="flex items-center gap-2 text-xs text-ink-muted">
      <span className="w-24 shrink-0">{label}</span>
      {children}
    </label>
  );
}

interface RuleFormProps {
  readonly rule: LocalAlertRuleView;
  readonly onChange: (patch: Partial<LocalAlertRuleView>) => void;
}

function RuleForm({ rule, onChange }: RuleFormProps): JSX.Element {
  const toggleChannel = (channel: 'banner' | 'os', on: boolean) =>
    onChange({
      channels: on
        ? [...rule.channels.filter((c) => c !== channel), channel]
        : rule.channels.filter((c) => c !== channel),
    });
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pb-3 pl-2 border-l border-border-subtle">
      <Field label="Name">
        <input
          className={`${INPUT_CLASS} w-56`}
          value={rule.name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </Field>
      <Field label="Severity">
        <select
          className={INPUT_CLASS}
          value={rule.severity}
          onChange={(e) => onChange({ severity: e.target.value as LocalAlertRuleView['severity'] })}
        >
          <option value="info">info</option>
          <option value="warning">warning</option>
          <option value="critical">critical</option>
        </select>
      </Field>
      <Field label="Fires when">
        <span className="flex items-center gap-2">
          <select
            aria-label="Operator"
            className={INPUT_CLASS}
            value={rule.operator}
            onChange={(e) =>
              onChange({ operator: e.target.value as LocalAlertRuleView['operator'] })
            }
          >
            {(Object.keys(OPERATOR_SYMBOL) as LocalAlertRuleView['operator'][]).map((op) => (
              <option key={op} value={op}>
                {OPERATOR_SYMBOL[op]} {op.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
          <input
            aria-label="Threshold"
            type="number"
            step="any"
            className={`${INPUT_CLASS} w-24`}
            value={numberInputValue(rule.threshold)}
            onChange={(e) => onChange({ threshold: parseNumberInput(e.target.value) })}
          />
        </span>
      </Field>
      {/* The engine ignores windowSeconds on a cost rule; the value is kept
          because the schema requires it. */}
      {rule.windowSeconds !== undefined && rule.type !== 'cost.window' && (
        <Field label="Window (s)">
          <input
            type="number"
            min={5}
            className={`${INPUT_CLASS} w-24`}
            value={numberInputValue(rule.windowSeconds)}
            onChange={(e) => onChange({ windowSeconds: parseNumberInput(e.target.value) })}
          />
        </Field>
      )}
      {rule.type === 'cost.window' && (
        <Field label="Cost period">
          <select
            className={INPUT_CLASS}
            value={rule.costPeriod ?? 'session'}
            onChange={(e) =>
              onChange({
                costPeriod: e.target.value as NonNullable<LocalAlertRuleView['costPeriod']>,
              })
            }
          >
            <option value="session">session</option>
            <option value="today">today</option>
            <option value="week">week</option>
          </select>
        </Field>
      )}
      {rule.type === 'antipattern.count' && (
        <Field label="Pattern">
          <select
            className={INPUT_CLASS}
            value={rule.patternType ?? ''}
            onChange={(e) => onChange({ patternType: e.target.value || undefined })}
          >
            <option value="">any</option>
            {ANTI_PATTERN_TYPES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </Field>
      )}
      {rule.type === 'latency.percentile' && (
        <Field label="Percentile">
          <select
            className={INPUT_CLASS}
            value={rule.percentile ?? 95}
            onChange={(e) =>
              onChange({
                percentile: Number(e.target.value) as NonNullable<LocalAlertRuleView['percentile']>,
              })
            }
          >
            <option value={50}>p50</option>
            <option value={95}>p95</option>
            <option value={99}>p99</option>
          </select>
        </Field>
      )}
      {(rule.type === 'latency.percentile' || rule.type === 'tool.failure') && (
        <Field label={rule.type === 'tool.failure' ? 'Tool' : 'Tool (optional)'}>
          <input
            className={`${INPUT_CLASS} w-48`}
            value={rule.tool ?? ''}
            onChange={(e) => onChange({ tool: e.target.value || undefined })}
          />
        </Field>
      )}
      <Field label="Cooldown (s)">
        <input
          type="number"
          min={0}
          className={`${INPUT_CLASS} w-24`}
          value={numberInputValue(rule.deduplicateSeconds)}
          onChange={(e) => onChange({ deduplicateSeconds: parseNumberInput(e.target.value) })}
        />
      </Field>
      <Field label="Notify via">
        <span className="flex items-center gap-3">
          {(['banner', 'os'] as const).map((channel) => (
            <label key={channel} className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={rule.channels.includes(channel)}
                onChange={(e) => toggleChannel(channel, e.target.checked)}
              />
              {channel}
            </label>
          ))}
        </span>
      </Field>
      <Field label="Description">
        <input
          className={`${INPUT_CLASS} w-72`}
          value={rule.description ?? ''}
          onChange={(e) => onChange({ description: e.target.value || undefined })}
        />
      </Field>
    </div>
  );
}

interface RuleRowProps {
  readonly rule: LocalAlertRuleView;
  readonly editable: boolean;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onChange: (patch: Partial<LocalAlertRuleView>) => void;
  readonly onDelete: () => void;
}

function RuleRow({
  rule,
  editable,
  expanded,
  onToggleExpanded,
  onChange,
  onDelete,
}: RuleRowProps): JSX.Element {
  return (
    <div data-testid="local-alert-rule">
      <div className="flex items-center gap-3 py-1.5 flex-wrap">
        {editable && (
          <input
            type="checkbox"
            aria-label={`Enable ${rule.name}`}
            checked={rule.enabled}
            onChange={(e) => onChange({ enabled: e.target.checked })}
          />
        )}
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
        {editable && (
          <span className="ml-auto flex gap-2">
            <Button size="sm" variant="ghost" onClick={onToggleExpanded}>
              {expanded ? 'Done' : 'Edit'}
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={onDelete}
              aria-label={`Delete ${rule.name}`}
            >
              Delete
            </Button>
          </span>
        )}
      </div>
      {editable && expanded && <RuleForm rule={rule} onChange={onChange} />}
    </div>
  );
}

export function LocalAlertRulesCard(): JSX.Element {
  const queryClient = useQueryClient();
  const rulesQ = useQuery<AlertRulesResponse | null>({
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

  // The unsaved list plus the file revision it was started from. The
  // revision is pinned when editing starts, not read at save time, so a
  // refetch after a hand edit cannot make the overwrite look current.
  const [draft, setDraft] = useState<{
    readonly rules: readonly LocalAlertRuleView[];
    readonly baseRevision: string;
  } | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [newType, setNewType] = useState<LocalAlertRuleType>('cost.window');

  const saveMutation = useMutation({
    mutationFn: (d: NonNullable<typeof draft>) =>
      saveAlertRules(
        d.baseRevision,
        d.rules.map(({ firing: _firing, ...rule }) => rule),
      ),
    onSuccess: () => {
      setDraft(null);
      setExpandedId(null);
      void queryClient.invalidateQueries({ queryKey: qk.alertsRules });
    },
  });

  const data = rulesQ.data;
  const file = data?.file;
  const editable = file !== undefined && !file.unparseable && file.invalid.length === 0;
  const rules = draft?.rules ?? data?.rules ?? [];

  function edit(update: (rules: readonly LocalAlertRuleView[]) => readonly LocalAlertRuleView[]) {
    if (!file) return;
    saveMutation.reset();
    setDraft({ rules: update(rules), baseRevision: draft?.baseRevision ?? file.revision });
  }

  const saveError = saveMutation.error;
  const saveErrorLines =
    saveError instanceof AlertRulesSaveError
      ? saveError.errors.length > 0
        ? saveError.errors
        : [SAVE_ERROR_COPY[saveError.code] ?? `Save failed (${saveError.code}).`]
      : saveError
        ? [`Save failed: ${String(saveError)}`]
        : [];

  return (
    <Card padding="md" className="mb-4">
      <SectionHeader
        title="Local Alert Rules"
        subtitle="Rules Preflight is evaluating on this machine, stored in alerts/rules.json in your storage folder. Saved changes take effect immediately."
      />
      {rulesQ.isLoading && <EmptyState icon="clock" variant="loading" title="Loading..." />}
      {rulesQ.isError && (
        <div className="text-accent-red text-xs">Error loading local alert rules.</div>
      )}
      {data === null && (
        <p className="text-xs text-ink-muted">
          Local alerts are off. Set <code>alerts.enabled</code> to true in your config to turn them
          on.
        </p>
      )}
      {data && file && !editable && (
        <div role="note" className="text-xs text-accent-amber mb-3">
          <p>
            {file.unparseable
              ? 'rules.json is not valid JSON, so these rules are read-only here.'
              : 'rules.json has entries that failed validation, so these rules are read-only here. Saving would drop them.'}{' '}
            Fix the file by hand.
          </p>
          {file.invalid.length > 0 && (
            <ul className="list-disc ml-4 mt-1">
              {file.invalid.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {data && rules.length === 0 && (
        <p className="text-xs text-ink-muted">
          Local alerts are on, but no rules are loaded.
          {editable ? ' Add one below.' : ''}
        </p>
      )}
      {data && rules.length > 0 && (
        <div>
          {rules.map((rule) => (
            <RuleRow
              key={rule.id}
              rule={rule}
              editable={editable}
              expanded={expandedId === rule.id}
              onToggleExpanded={() => setExpandedId(expandedId === rule.id ? null : rule.id)}
              onChange={(patch) =>
                edit((rs) => rs.map((r) => (r.id === rule.id ? { ...r, ...patch } : r)))
              }
              onDelete={() => edit((rs) => rs.filter((r) => r.id !== rule.id))}
            />
          ))}
        </div>
      )}
      {data && editable && (
        <div className="mt-3 flex items-center gap-3 flex-wrap border-t border-border-subtle pt-3">
          <select
            aria-label="New rule type"
            className={INPUT_CLASS}
            value={newType}
            onChange={(e) => setNewType(e.target.value as LocalAlertRuleType)}
          >
            {RULE_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <Button
            variant="secondary"
            onClick={() => {
              const rule = newRule(newType, rules);
              edit((rs) => [...rs, rule]);
              setExpandedId(rule.id);
            }}
          >
            Add rule
          </Button>
          {draft && (
            <>
              <Button
                variant="primary"
                onClick={() => saveMutation.mutate(draft)}
                disabled={saveMutation.isPending}
                loading={saveMutation.isPending}
              >
                {saveMutation.isPending ? 'Saving…' : 'Save rules'}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setDraft(null);
                  setExpandedId(null);
                  saveMutation.reset();
                  void queryClient.invalidateQueries({ queryKey: qk.alertsRules });
                }}
                disabled={saveMutation.isPending}
              >
                Discard changes
              </Button>
              <span className="text-xs text-accent-amber">Unsaved changes</span>
            </>
          )}
        </div>
      )}
      {saveErrorLines.length > 0 && (
        <ul role="alert" className="mt-2 text-xs text-accent-red list-disc ml-4">
          {saveErrorLines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}
