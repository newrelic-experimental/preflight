import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

import { ReportedSpendEntrySchema } from '../config.js';
import { parseStoredReportedSpend, type ReportedSpend } from './reported-spend.js';

export const MAX_REPORTED_SPEND_FILE_BYTES = 64 * 1024;

const ReportedSpendEntriesSchema = z.array(ReportedSpendEntrySchema);

export type ReportedSpendFileRead =
  { readonly entries: readonly ReportedSpend[] } | { readonly error: string };

export function readReportedSpendFile(path: string): ReportedSpendFileRead {
  if (!isAbsolute(path)) return { error: 'must be an absolute path' };
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    if (fstatSync(fd).size > MAX_REPORTED_SPEND_FILE_BYTES) {
      return { error: `is larger than ${MAX_REPORTED_SPEND_FILE_BYTES / 1024} KiB` };
    }
    text = readFileSync(fd, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      error: code === 'ENOENT' ? 'was not found' : `could not be read (${code ?? 'error'})`,
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { error: 'is not valid JSON' };
  }
  const raw = (json as { reportedSpend?: unknown } | null)?.reportedSpend;
  if (!Array.isArray(raw)) {
    return { error: 'must be an object with a reportedSpend array' };
  }
  const parsed = ReportedSpendEntriesSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const [index, field] = issue.path;
    const at = `reportedSpend[${String(index)}]${field === undefined ? '' : `.${String(field)}`}`;
    return { error: `has an invalid ${at}: ${issue.message}` };
  }
  return { entries: parseStoredReportedSpend(parsed.data) };
}
