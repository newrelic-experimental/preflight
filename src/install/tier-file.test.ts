import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTierFile } from './tier-file.js';

describe('readTierFile', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function write(content: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'tier-file-'));
    dirs.push(dir);
    const path = join(dir, 'tier.json');
    writeFileSync(path, content);
    return path;
  }

  it('parses a JSON tier definition', () => {
    expect(readTierFile(write('{"name":"nr-it"}'))).toEqual({ name: 'nr-it' });
  });

  it('names the file when it is missing', () => {
    expect(() => readTierFile('/nonexistent/tier.json')).toThrow('Cannot read --tier-file');
  });

  it('does not echo file content when the JSON is invalid', () => {
    const path = write('{"licenseKey": "secret-value",');
    expect(() => readTierFile(path)).toThrow('is not valid JSON');
    expect(() => readTierFile(path)).not.toThrow(/secret-value/);
  });
});
