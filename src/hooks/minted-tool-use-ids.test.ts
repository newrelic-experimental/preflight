import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  countMintedToolUseId,
  FAILURE_AFTER_POST_MS,
  mintToolUseId,
  takeMintedToolUseId,
} from './minted-tool-use-ids.js';

describe('a failure that follows a post of the same call', () => {
  const INPUT = { command: 'ls' };
  let dir: string;
  let buffer: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'minted-ids-'));
    buffer = join(dir, 'buffer-s.jsonl');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const result = (at: number) =>
    takeMintedToolUseId(buffer, 'Bash', at, { failure: false, input: INPUT });
  const failure = (at: number) =>
    takeMintedToolUseId(buffer, 'Bash', at, { failure: true, input: INPUT });

  it.each([
    [FAILURE_AFTER_POST_MS, true],
    [FAILURE_AFTER_POST_MS + 1, false],
  ])('takes the id of the call it follows %i ms after the post: %s', (gap, pairs) => {
    const id = mintToolUseId(buffer, 'Bash', 1_000);
    expect(result(2_000)).toBe(id);

    expect(failure(2_000 + gap)).toBe(pairs ? id : undefined);
  });

  it('takes the id of a call a late post completed after it was counted', () => {
    const id = mintToolUseId(buffer, 'Bash', 1_000)!;
    countMintedToolUseId(buffer, id, 200_000);
    expect(result(100_000)).toBe(id);

    expect(failure(100_500)).toBe(id);
  });

  it('tells apart long inputs that share the part it hashes but not their length', () => {
    const long = 'x'.repeat(70_000);
    mintToolUseId(buffer, 'Bash', 1_000);
    takeMintedToolUseId(buffer, 'Bash', 2_000, { failure: false, input: { command: long } });

    expect(
      takeMintedToolUseId(buffer, 'Bash', 2_500, {
        failure: true,
        input: { command: `${long}y` },
      }),
    ).toBeUndefined();
  });

  it('never gives the id of a completed call to a later post', () => {
    mintToolUseId(buffer, 'Bash', 1_000);
    result(2_000);

    expect(result(2_500)).toBeUndefined();
  });
});
