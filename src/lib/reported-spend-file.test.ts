import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { MAX_REPORTED_SPEND_FILE_BYTES, readReportedSpendFile } from './reported-spend-file.js';
import { resolveReportedSpend, type ReportedSpend } from './reported-spend.js';

describe('readReportedSpendFile', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-spend-file-test-'));
    file = path.join(dir, 'spend.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns the entries with the asOf the file gives', () => {
    const reportedSpend = [
      { periodKind: 'daily', amountUsd: 412.5, asOf: '2026-11-20T15:00:00.000Z' },
      { periodKind: 'weekly', amountUsd: 2100, asOf: '2026-11-19T09:00:00.000Z' },
    ];
    fs.writeFileSync(file, JSON.stringify({ reportedSpend }));

    expect(readReportedSpendFile(file)).toEqual({ entries: reportedSpend });
  });

  it('reports a missing file', () => {
    expect(readReportedSpendFile(file)).toEqual({ error: 'was not found' });
  });

  it('rejects a relative path even when it resolves to a valid file', () => {
    fs.writeFileSync(file, JSON.stringify({ reportedSpend: [] }));

    expect(readReportedSpendFile(path.relative(process.cwd(), file))).toEqual({
      error: 'must be an absolute path',
    });
  });

  it('reads a file that starts with a UTF-8 BOM', () => {
    const reportedSpend = [
      { periodKind: 'daily', amountUsd: 412.5, asOf: '2026-11-20T15:00:00.000Z' },
    ];
    fs.writeFileSync(
      file,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ reportedSpend })),
      ]),
    );

    expect(readReportedSpendFile(file)).toEqual({ entries: reportedSpend });
  });

  it('reports a file that is not JSON', () => {
    fs.writeFileSync(file, '{"reportedSpend": [');

    expect(readReportedSpendFile(file)).toEqual({ error: 'is not valid JSON' });
  });

  it('reads a file at the size cap and rejects one a byte over it', () => {
    const body = JSON.stringify({ reportedSpend: [] });
    fs.writeFileSync(file, body.padEnd(MAX_REPORTED_SPEND_FILE_BYTES, ' '));
    expect(readReportedSpendFile(file)).toEqual({ entries: [] });

    fs.writeFileSync(file, body.padEnd(MAX_REPORTED_SPEND_FILE_BYTES + 1, ' '));
    expect(readReportedSpendFile(file)).toEqual({ error: 'is larger than 64 KiB' });
  });

  it.each([
    ['a bare array', []],
    ['null', null],
    ['a non-array reportedSpend', { reportedSpend: { periodKind: 'daily' } }],
    ['no reportedSpend key', { spend: [] }],
  ])('rejects %s', (_name, json) => {
    fs.writeFileSync(file, JSON.stringify(json));

    expect(readReportedSpendFile(file)).toEqual({
      error: 'must be an object with a reportedSpend array',
    });
  });

  it('names an entry that is not an object', () => {
    fs.writeFileSync(file, JSON.stringify({ reportedSpend: [5] }));

    expect(readReportedSpendFile(file)).toEqual({
      error: expect.stringMatching(/^has an invalid reportedSpend\[0\]: /),
    });
  });

  it('rejects the whole file when one entry breaks the rules', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        reportedSpend: [
          { periodKind: 'daily', amountUsd: 1, asOf: '2026-11-20T15:00:00.000Z' },
          { periodKind: 'monthly', amountUsd: 1, asOf: '2026-11-20T15:00:00.000Z' },
        ],
      }),
    );

    expect(readReportedSpendFile(file)).toEqual({
      error: "has an invalid reportedSpend[1].periodKind: must be 'daily' or 'weekly'",
    });
  });
});

describe('resolveReportedSpend', () => {
  const at = '2026-11-20T15:00:00.000Z';
  const daily = (amountUsd: number): ReportedSpend => ({
    periodKind: 'daily',
    amountUsd,
    asOf: at,
  });
  const weekly = (amountUsd: number): ReportedSpend => ({
    periodKind: 'weekly',
    amountUsd,
    asOf: at,
  });

  it('marks typed-in entries manual when there is no file', () => {
    expect(resolveReportedSpend([daily(1), weekly(2)], [])).toEqual([
      { ...daily(1), source: 'manual' },
      { ...weekly(2), source: 'manual' },
    ]);
  });

  it('lets a file entry replace the typed-in one for its own period only', () => {
    expect(resolveReportedSpend([daily(1), weekly(2)], [daily(9)])).toEqual([
      { ...weekly(2), source: 'manual' },
      { ...daily(9), source: 'file' },
    ]);
  });
});
