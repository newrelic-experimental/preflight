import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCostAuditCli } from './cost-audit-cli.js';

const SESSION = '11111111-2222-3333-4444-555555555555';

function line(id: string): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-10-06T12:00:00.000Z',
    message: {
      id,
      model: 'claude-sonnet-4-5',
      usage: { input_tokens: 1000, output_tokens: 500 },
      content: [],
    },
  });
}

describe('runCostAuditCli', () => {
  let root: string;
  let stdout: string[];
  let stderr: string[];
  let outSpy: ReturnType<typeof jest.spyOn>;
  let errSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cost-audit-'));
    stdout = [];
    stderr = [];
    outSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    errSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    outSpy.mockRestore();
    errSpy.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });

  function layout(): { storage: string; projects: string } {
    const storage = join(root, 'storage');
    const projects = join(root, 'projects');
    mkdirSync(join(storage, 'sessions'), { recursive: true });
    mkdirSync(join(projects, 'proj', SESSION, 'subagents', 'workflows', 'wf_1'), {
      recursive: true,
    });
    writeFileSync(
      join(projects, 'proj', `${SESSION}.jsonl`),
      [line('m1'), line('m1'), line('m2')].join('\n'),
    );
    writeFileSync(
      join(projects, 'proj', SESSION, 'subagents', 'workflows', 'wf_1', 'agent-a.jsonl'),
      line('s1'),
    );
    writeFileSync(
      join(storage, 'sessions', `2026-10-06_${SESSION}.json`),
      JSON.stringify({
        estimatedCostUsd: 100,
        costByDayUsd: { '2026-10-06': 60, '2026-10-07': 30 },
      }),
    );
    return { storage, projects };
  }

  it('prints the repriced total beside the saved total and day-bucket sum', () => {
    const { storage, projects } = layout();
    const code = runCostAuditCli([SESSION, '--storage-path', storage, '--projects-dir', projects]);
    const text = stdout.join('');
    expect(code).toBe(0);
    expect(text).toContain('Distinct API calls: 3 (1 repeated lines ignored)');
    expect(text).toContain('Transcripts: 2 (1 subagent)');
    expect(text).toContain(`Saved 2026-10-06_${SESSION}.json: total $100.00`);
    expect(text).toContain('day buckets sum $90.00');
    expect(text).toContain('2026-10-06');
  });

  it('writes nothing', () => {
    const { storage, projects } = layout();
    const file = join(storage, 'sessions', `2026-10-06_${SESSION}.json`);
    const before = readFileSync(file, 'utf-8');
    runCostAuditCli([SESSION, '--storage-path', storage, '--projects-dir', projects]);
    expect(readFileSync(file, 'utf-8')).toBe(before);
  });

  it('fails when the session has no transcript', () => {
    const { storage, projects } = layout();
    expect(
      runCostAuditCli([
        '99999999-2222-3333-4444-555555555555',
        '--storage-path',
        storage,
        '--projects-dir',
        projects,
      ]),
    ).toBe(1);
    expect(stderr.join('')).toContain('No transcript');
  });

  it('rejects a missing id, an id with path characters and an unknown option', () => {
    expect(runCostAuditCli([])).toBe(1);
    expect(runCostAuditCli(['../../etc/passwd'])).toBe(1);
    expect(runCostAuditCli([SESSION, '--nope'])).toBe(1);
  });
});
