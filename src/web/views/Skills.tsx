import type { JSX, ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useLocation } from 'wouter';
// The raw query: wouter's own useSearch runs decodeURI first, so a name holding "%20" would
// be decoded twice.
import { useSearch } from 'wouter/use-browser-location';
import {
  fetchSkillDetail,
  fetchSkills,
  qk,
  type SkillOutcome,
  type SkillOutcomeMix,
  type SkillOutcomeSource,
  type OpenSkillRunRow,
  type SkillRow,
  type SkillRunRow,
} from '../api/client';
import { EmptyState } from '../components/EmptyState';
import { Panel, Pill, Tabs } from '../components/ui';
import { formatPct, formatRelativeTime, formatUsd, formatUsdOrDash } from '../lib/format';

type SkillsWindow = '7' | '30' | '90';

const SKILLS_WINDOWS: readonly SkillsWindow[] = ['7', '30', '90'];
const DEFAULT_WINDOW: SkillsWindow = '30';

const RUN_APPEARS =
  'A run appears here once its session is next saved, in progress until its outcome is known.';

function parseWindow(value: string | null): SkillsWindow {
  return SKILLS_WINDOWS.find((w) => w === value) ?? DEFAULT_WINDOW;
}

// Partial is hatched as well: in the light theme its amber sits too close to failed's red.
const HATCH =
  'repeating-linear-gradient(135deg, transparent 0 2px, rgb(255 255 255 / 0.5) 2px 3px)';

const OUTCOMES: readonly {
  key: SkillOutcome;
  label: string;
  swatch: string;
  pattern?: string;
}[] = [
  { key: 'succeeded', label: 'Succeeded', swatch: 'bg-accent-green' },
  { key: 'partial', label: 'Partial', swatch: 'bg-accent-amber', pattern: HATCH },
  { key: 'failed', label: 'Failed', swatch: 'bg-accent-red' },
  { key: 'unknown', label: 'Unknown', swatch: 'bg-ink-muted' },
];

const SOURCES: readonly { key: SkillOutcomeSource; label: string }[] = [
  { key: 'reported', label: 'Reported' },
  { key: 'inferred', label: 'Inferred' },
];

const TH = 'px-3 py-2 text-left text-[10px] uppercase tracking-wider text-ink-muted font-semibold';
const TD = 'px-3 py-2 tabular-nums';

function OutcomeLegend(): JSX.Element {
  return (
    <div className="flex items-center gap-3 text-[10px] text-ink-subtle">
      {OUTCOMES.map((o) => (
        <span key={o.key} className="inline-flex items-center gap-1">
          <span
            aria-hidden="true"
            className={`inline-block h-2 w-2 rounded-sm ${o.swatch}`}
            style={{ backgroundImage: o.pattern }}
          />
          {o.label}
        </span>
      ))}
    </div>
  );
}

/** One labelled bar per source, so reported and inferred never differ by color alone. */
function OutcomeMix({ mix }: { readonly mix: SkillOutcomeMix }): JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      {SOURCES.map(({ key, label }) => {
        const counts = mix[key];
        const total = OUTCOMES.reduce((sum, o) => sum + counts[o.key], 0);
        const parts = OUTCOMES.filter((o) => counts[o.key] > 0);
        const summary = parts.map((o) => `${counts[o.key]} ${o.label.toLowerCase()}`).join(', ');
        return (
          <div
            key={key}
            className="flex items-center gap-2 text-[10px]"
            role="img"
            aria-label={`${label}: ${summary || 'none'}`}
          >
            <span className="w-12 text-ink-subtle">{label}</span>
            <span aria-hidden="true" className="flex h-2 w-24 gap-[2px] rounded-sm bg-surface-5">
              {parts.map((o) => (
                <span
                  key={o.key}
                  title={`${label} ${o.label.toLowerCase()}: ${counts[o.key]} of ${total}`}
                  className={`h-full first:rounded-l-sm last:rounded-r-sm ${o.swatch}`}
                  style={{ width: `${(counts[o.key] / total) * 100}%`, backgroundImage: o.pattern }}
                />
              ))}
            </span>
            <span className="tabular-nums text-ink-muted">{total}</span>
          </div>
        );
      })}
    </div>
  );
}

function Table({
  label,
  head,
  children,
}: {
  readonly label: string;
  readonly head: readonly string[];
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="overflow-x-auto rounded-lg border border-border-subtle">
      <table className="w-full text-xs" aria-label={label}>
        <thead className="bg-surface-5 border-b border-border-subtle">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className={TH}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">{children}</tbody>
      </table>
    </div>
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** Finished runs, and the running ones beside them when there are any. */
function runCount(
  runs: number,
  openRuns: number,
  finished: (n: number) => string = String,
): string {
  return openRuns > 0 ? `${runs} finished · ${openRuns} in progress` : finished(runs);
}

function adoption(skill: SkillRow, sessionCount: number): string {
  return `${skill.sessionCount} of ${sessionCount} (${formatPct((skill.sessionCount / sessionCount) * 100)})`;
}

/** One row of a skill's newest runs; a running run and a finished one differ in `when` and `outcome`. */
function RunRow({
  run,
  at,
  when,
  outcome,
}: {
  readonly run: SkillRunRow | OpenSkillRunRow;
  /** The time `when` describes, shown in full on hover. */
  readonly at: number;
  readonly when: string;
  readonly outcome: ReactNode;
}): JSX.Element {
  return (
    <tr>
      <td className={`${TD} text-ink-subtle`} title={new Date(at).toLocaleString()}>
        {when}
      </td>
      <td className={TD}>{run.source === 'slash' ? 'Slash command' : 'Skill tool'}</td>
      <td className={TD}>{outcome}</td>
      <td className={TD}>{run.toolCallCount}</td>
      <td className={TD}>{run.errorCount}</td>
      <td className={TD}>{formatUsd(run.costUsd)}</td>
      <td className={`${TD} font-mono text-ink-muted`} title={run.sessionId}>
        {run.sessionId.slice(0, 8)}
      </td>
    </tr>
  );
}

function SkillDetailPanels({
  name,
  days,
  explainEmpty = true,
}: {
  readonly name: string;
  readonly days: number;
  /** False when the page's empty state above already says when a run appears. */
  readonly explainEmpty?: boolean;
}): JSX.Element {
  const { data, error } = useQuery({
    queryKey: qk.skillDetail(name, days),
    queryFn: ({ signal }) => fetchSkillDetail(name, days, signal),
  });
  if (error) return <div className="text-accent-red text-xs">Error loading {name}.</div>;
  if (!data) return <EmptyState variant="inline-loading" title="Loading..." />;
  if (!data.skill) {
    return (
      <div className="text-xs text-ink-muted">
        No runs of {name} in the last {days} days.{explainEmpty && ` ${RUN_APPEARS}`}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Panel
        title={`${name} by version`}
        {...(data.skill.owner && { subtitle: `Owner: ${data.skill.owner}` })}
        tooltip="A version is the hash of the skill file when the run started. Editing the file starts a new version. Preflight records no hash under highSecurity, on some platforms, or when it cannot read the file."
      >
        <Table label="Versions" head={['Version', 'Runs', 'Cost / run', 'Outcomes', 'Last run']}>
          {data.versions.map((v) => (
            <tr key={v.hash ?? 'none'}>
              <td className={`${TD} font-mono`} title={v.hash ?? undefined}>
                {v.hash ? v.hash.slice(0, 12) : 'No file hash recorded'}
              </td>
              <td className={TD}>{runCount(v.runs, v.openRuns)}</td>
              <td className={TD}>{formatUsdOrDash(v.costPerRunUsd)}</td>
              <td className="px-3 py-2">
                <OutcomeMix mix={v.outcomes} />
              </td>
              <td className={`${TD} text-ink-subtle`}>{formatRelativeTime(v.lastRunAt)}</td>
            </tr>
          ))}
        </Table>
      </Panel>
      <Panel
        title={`Newest runs of ${name}`}
        subtitle={`${data.openRuns.length + data.runs.length} shown`}
        tooltip="A run in progress shows its tool calls and cost so far. It is Running while its agent works, then Awaiting outcome until the next prompt or skill shows how it went."
      >
        <Table
          label="Runs"
          head={['Ended', 'Started by', 'Outcome', 'Tool calls', 'Errors', 'Cost', 'Session']}
        >
          {data.openRuns.map((r) => (
            <RunRow
              key={r.runId}
              run={r}
              at={r.startedAt}
              when={`Not yet (started ${formatRelativeTime(r.startedAt)})`}
              outcome={
                <Pill tone={r.stopped ? 'neutral' : 'info'} size="sm" bordered>
                  {r.stopped ? 'Awaiting outcome' : 'Running'}
                </Pill>
              }
            />
          ))}
          {data.runs.map((r) => (
            <RunRow
              key={r.runId}
              run={r}
              at={r.endedAt}
              when={formatRelativeTime(r.endedAt)}
              outcome={
                <>
                  {r.outcome} <span className="text-ink-muted">({r.outcomeSource})</span>
                  {r.outcomeSource === 'reported' && r.inferredOutcome !== r.outcome && (
                    <span className="text-ink-muted"> · inferred {r.inferredOutcome}</span>
                  )}
                  {r.reason && <span className="text-ink-muted"> · {r.reason}</span>}
                </>
              }
            />
          ))}
        </Table>
      </Panel>
    </div>
  );
}

export function Skills(): JSX.Element {
  // The open skill and the window live in ?skill= and ?days= so a link can open them and a
  // reload keeps them. The default window is left out of the URL.
  const search = useSearch();
  const [location, navigate] = useLocation();
  const query = new URLSearchParams(search);
  const selected = query.get('skill') || null;
  const windowDays = parseWindow(query.get('days'));
  const setParam = (key: 'skill' | 'days', value: string | null): void => {
    const params = new URLSearchParams(search);
    if (value === null) params.delete(key);
    else params.set(key, value);
    const next = params.toString();
    navigate(next ? `${location}?${next}` : location, { replace: true });
  };
  const setSelected = (name: string | null): void => setParam('skill', name);
  const setWindowDays = (w: SkillsWindow): void =>
    setParam('days', w === DEFAULT_WINDOW ? null : w);
  const days = Number(windowDays);
  const { data, isLoading, isPlaceholderData, error, refetch } = useQuery({
    queryKey: qk.skills(days),
    queryFn: ({ signal }) => fetchSkills(days, signal),
    placeholderData: keepPreviousData,
  });
  const empty = data !== undefined && data.totalRuns + data.openRuns === 0;

  return (
    <section>
      <div className="flex items-center justify-between gap-2 mb-4">
        <h1 className="text-xl font-semibold gradient-text">Skills</h1>
        <Tabs<SkillsWindow>
          value={windowDays}
          onChange={setWindowDays}
          options={[
            { value: '7', label: '7d' },
            { value: '30', label: '30d' },
            { value: '90', label: '90d' },
          ]}
          ariaLabel="Skills window"
        />
      </div>

      {isLoading && <EmptyState icon="clock" variant="loading" title="Loading..." />}

      {error && (
        <div className="text-accent-red text-xs flex items-center gap-2">
          <span>Error loading skills.</span>
          <button
            onClick={() => void refetch()}
            className="text-[10px] text-ink-muted hover:text-ink-base transition-colors"
          >
            Retry
          </button>
        </div>
      )}

      {data && empty && (
        <EmptyState
          icon="code"
          title={`No skill runs in the last ${data.windowDays} days.`}
          subtitle={RUN_APPEARS}
        />
      )}
      {data && empty && selected && (
        <div className="mt-3">
          <SkillDetailPanels name={selected} days={days} explainEmpty={false} />
        </div>
      )}

      {data && !empty && (
        <div
          aria-busy={isPlaceholderData}
          className={`flex flex-col gap-3 transition-opacity ${isPlaceholderData ? 'opacity-50' : ''}`}
        >
          <Panel
            title="Skills"
            subtitle={`${runCount(data.totalRuns, data.openRuns, (n) => plural(n, 'run'))} · ${plural(data.sessionCount, 'session')} active in the window`}
            tooltip="Owner is the skill file's metadata.author, else its plugin's author. Reported outcomes come from the model calling nr_observe_report_skill_outcome. Inferred ones are Preflight's reading of the run's failed calls, retries, anti-patterns and reruns. Select a skill to see its versions and newest runs."
            action={<OutcomeLegend />}
          >
            <Table
              label="Skills"
              head={[
                'Skill',
                'Owner',
                'Runs',
                'Sessions',
                'Cost / run',
                'Errors',
                'Outcomes',
                'Last run',
              ]}
            >
              {data.skills.map((s) => (
                <tr
                  key={s.skillName}
                  className={s.skillName === selected ? 'bg-surface-5' : 'hover:bg-surface-5'}
                >
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      aria-pressed={s.skillName === selected}
                      onClick={() => setSelected(s.skillName === selected ? null : s.skillName)}
                      className="text-accent-cyan hover:underline font-medium break-all text-left"
                    >
                      {s.skillName}
                    </button>
                    {s.origin && (
                      <span className="ml-2">
                        <Pill tone="neutral" size="sm">
                          {s.origin}
                        </Pill>
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 break-words">{s.owner}</td>
                  <td className={TD}>{runCount(s.runs, s.openRuns)}</td>
                  <td className={TD}>{adoption(s, data.sessionCount)}</td>
                  <td className={TD}>{formatUsdOrDash(s.costPerRunUsd)}</td>
                  <td className={TD}>{s.errorCount}</td>
                  <td className="px-3 py-2">
                    <OutcomeMix mix={s.outcomes} />
                  </td>
                  <td className={`${TD} text-ink-subtle`}>{formatRelativeTime(s.lastRunAt)}</td>
                </tr>
              ))}
            </Table>
          </Panel>
          {selected && <SkillDetailPanels name={selected} days={days} />}
        </div>
      )}
    </section>
  );
}
