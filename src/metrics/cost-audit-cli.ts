/**
 * `preflight cost-audit <session-id>`: reprices one Claude Code session from
 * its transcripts and prints the result beside the total Preflight saved for
 * it. Read-only, and it never loads the Preflight config: the two directories
 * it reads are options with defaults.
 */

import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { auditTranscripts, type TranscriptSource } from './transcript-cost-audit.js';

const USAGE = `Usage: preflight cost-audit <session-id> [--storage-path <dir>] [--projects-dir <dir>]

Reprices a Claude Code session from its transcripts (parent and subagent) at the
current list prices and compares it with the total saved in its session file.
Reads only; changes nothing.

  --storage-path <dir>   Preflight storage (default ~/.newrelic-preflight)
  --projects-dir <dir>   Claude Code projects (default ~/.claude/projects)
`;

const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

interface Options {
  readonly sessionId: string;
  readonly storagePath: string;
  readonly projectsDir: string;
}

function parseOptions(args: readonly string[]): Options | string {
  let sessionId: string | undefined;
  let storagePath = join(homedir(), '.newrelic-preflight');
  let projectsDir = join(homedir(), '.claude', 'projects');
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--storage-path' || arg === '--projects-dir') {
      const value = args[i + 1];
      if (value === undefined) return `${arg} needs a directory`;
      if (arg === '--storage-path') storagePath = value;
      else projectsDir = value;
      i += 1;
    } else if (arg.startsWith('-')) {
      return `Unknown option ${arg}`;
    } else if (sessionId === undefined) {
      sessionId = arg;
    } else {
      return 'Give one session id';
    }
  }
  if (sessionId === undefined) return 'Give a session id';
  if (!SESSION_ID.test(sessionId)) return 'The session id may hold only letters, digits, - and _';
  return { sessionId, storagePath, projectsDir };
}

function jsonlFilesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...jsonlFilesUnder(path));
    else if (entry.name.endsWith('.jsonl')) found.push(path);
  }
  return found.sort();
}

function linesOf(path: string): () => AsyncIterable<string> {
  return () =>
    createInterface({ input: createReadStream(path, { encoding: 'utf-8' }), crlfDelay: Infinity });
}

function transcriptsOf(projectsDir: string, sessionId: string): TranscriptSource[] {
  const sources: TranscriptSource[] = [];
  const subagents: TranscriptSource[] = [];
  if (!existsSync(projectsDir)) return sources;
  for (const project of readdirSync(projectsDir)) {
    const parent = join(projectsDir, project, `${sessionId}.jsonl`);
    if (existsSync(parent)) sources.push({ lines: linesOf(parent), subagent: false });
    const subDir = join(projectsDir, project, sessionId, 'subagents');
    if (existsSync(subDir) && statSync(subDir).isDirectory()) {
      for (const file of jsonlFilesUnder(subDir)) {
        subagents.push({ lines: linesOf(file), subagent: true });
      }
    }
  }
  return [...sources, ...subagents];
}

interface SavedSession {
  readonly file: string;
  readonly totalUsd: number | null;
  readonly byDayUsd: Readonly<Record<string, number>> | null;
}

function savedSessionsOf(storagePath: string, sessionId: string): SavedSession[] {
  const dir = join(storagePath, 'sessions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f.includes(sessionId))
    .sort()
    .map((file) => {
      try {
        const saved = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as {
          estimatedCostUsd?: unknown;
          costByDayUsd?: unknown;
        };
        const days = saved.costByDayUsd;
        return {
          file,
          totalUsd: typeof saved.estimatedCostUsd === 'number' ? saved.estimatedCostUsd : null,
          byDayUsd:
            days && typeof days === 'object'
              ? Object.fromEntries(
                  Object.entries(days).filter(
                    (entry): entry is [string, number] => typeof entry[1] === 'number',
                  ),
                )
              : null,
        };
      } catch {
        return { file, totalUsd: null, byDayUsd: null };
      }
    });
}

const usd = (n: number | null): string =>
  n === null
    ? 'n/a'
    : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function out(line = ''): void {
  process.stdout.write(line + '\n');
}

export async function runCostAuditCli(args: readonly string[]): Promise<number> {
  const options = parseOptions(args);
  if (typeof options === 'string') {
    process.stderr.write(`${options}\n\n${USAGE}`);
    return 1;
  }
  const sources = transcriptsOf(options.projectsDir, options.sessionId);
  if (sources.length === 0) {
    process.stderr.write(`No transcript for ${options.sessionId} under ${options.projectsDir}\n`);
    return 1;
  }
  const audit = await auditTranscripts(sources);
  const total = audit.mainUsd + audit.subagentUsd;

  out(`Session ${options.sessionId}`);
  out(`Transcripts: ${sources.length} (${sources.filter((s) => s.subagent).length} subagent)`);
  out(`Distinct API calls: ${audit.turns} (${audit.repeatedLines} repeated lines ignored)`);
  if (audit.unpricedTurns > 0) out(`Calls with no price (counted as $0): ${audit.unpricedTurns}`);
  out(
    `Repriced from transcripts: ${usd(total)} (main ${usd(audit.mainUsd)}, subagent ${usd(audit.subagentUsd)})`,
  );
  out(
    'Prices are the current list prices; a custom pricing file or rate multiplier is not applied.',
  );
  out();
  const saved = savedSessionsOf(options.storagePath, options.sessionId);
  if (saved.length === 0) {
    out(`No saved session file for this id under ${options.storagePath}/sessions`);
    out();
    out('Repriced by day:');
    for (const [day, dayUsd] of Object.entries(audit.byDayUsd)) out(`  ${day}  ${usd(dayUsd)}`);
  }
  for (const s of saved) {
    const ratio =
      s.totalUsd !== null && total > 0
        ? ` (${(s.totalUsd / total).toFixed(2)}x the repriced total)`
        : '';
    const daySum = s.byDayUsd ? Object.values(s.byDayUsd).reduce((sum, v) => sum + v, 0) : null;
    out(`Saved ${s.file}: total ${usd(s.totalUsd)}${ratio}, day buckets sum ${usd(daySum)}`);
    out();
    out('  day         repriced        saved');
    const days = new Set([...Object.keys(audit.byDayUsd), ...Object.keys(s.byDayUsd ?? {})]);
    for (const day of [...days].sort()) {
      const repriced = audit.byDayUsd[day];
      const savedDay = s.byDayUsd?.[day];
      out(
        `  ${day.padEnd(10)}  ${(repriced === undefined ? '-' : usd(repriced)).padStart(12)}  ${(savedDay === undefined ? '-' : usd(savedDay)).padStart(12)}`,
      );
    }
    out();
  }
  return 0;
}
