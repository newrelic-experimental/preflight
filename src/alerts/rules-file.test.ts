import { afterEach, describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { readRulesFile, validateRulesForSave, writeRulesFile } from './rules-file.js';

const RULE = {
  id: 'daily',
  name: 'Daily spend',
  type: 'budget.daily',
  severity: 'warning',
  threshold: 80,
};

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-rules-file-'));
  tmpDirs.push(dir);
  return dir;
}

describe('readRulesFile', () => {
  it('treats an absent file as an empty rule set', () => {
    const state = readRulesFile(path.join(makeDir(), 'rules.json'));
    expect(state).toMatchObject({ rules: [], invalid: [], unparseable: false });
  });

  it('reports invalid and duplicate entries without dropping the valid ones', () => {
    const file = path.join(makeDir(), 'rules.json');
    fs.writeFileSync(file, JSON.stringify([RULE, { id: 'x', type: 'nope' }, RULE]));
    const state = readRulesFile(file);
    expect(state.rules.map((r) => r.id)).toEqual(['daily']);
    expect(state.invalid).toHaveLength(2);
    expect(state.unparseable).toBe(false);
  });

  it('flags a file that is not valid JSON', () => {
    const file = path.join(makeDir(), 'rules.json');
    fs.writeFileSync(file, '[ nope');
    expect(readRulesFile(file).unparseable).toBe(true);
  });

  it('changes revision when the bytes change', () => {
    const file = path.join(makeDir(), 'rules.json');
    fs.writeFileSync(file, JSON.stringify([RULE]));
    const first = readRulesFile(file).revision;
    fs.writeFileSync(file, JSON.stringify([RULE], null, 2));
    expect(readRulesFile(file).revision).not.toBe(first);
  });
});

describe('validateRulesForSave', () => {
  it('rejects a non-array', () => {
    expect(validateRulesForSave({}).errors).toEqual(['rules must be an array']);
  });

  it('fills defaults on valid rules', () => {
    const { rules, errors } = validateRulesForSave([RULE]);
    expect(errors).toEqual([]);
    expect(rules[0]).toMatchObject({ enabled: true, operator: 'above', channels: ['banner'] });
  });

  it('indexes each problem and rejects duplicate ids', () => {
    const { errors } = validateRulesForSave([RULE, { ...RULE, id: 'b', threshold: 'x' }, RULE]);
    expect(errors.some((e) => e.startsWith('rules[1].threshold'))).toBe(true);
    expect(errors).toContain("rules[2].id: duplicate id 'daily'");
  });
});

describe('writeRulesFile', () => {
  it('writes the rules so readRulesFile sees them at the returned revision', () => {
    const file = path.join(makeDir(), 'alerts', 'rules.json');
    const { rules } = validateRulesForSave([RULE]);
    const revision = writeRulesFile(file, rules);
    const state = readRulesFile(file);
    expect(state.revision).toBe(revision);
    expect(state.rules).toHaveLength(1);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('keeps the same inode so the engine file watcher stays bound', () => {
    const file = path.join(makeDir(), 'rules.json');
    fs.writeFileSync(file, '[]');
    const before = fs.statSync(file).ino;
    writeRulesFile(file, validateRulesForSave([RULE]).rules);
    expect(fs.statSync(file).ino).toBe(before);
  });

  it('puts the old bytes back when the write fails after truncating the file', () => {
    const file = path.join(makeDir(), 'rules.json');
    const original = JSON.stringify([RULE]);
    fs.writeFileSync(file, original);
    const before = fs.statSync(file).ino;
    // Truncates like a real write, then fails the way a full disk does.
    const failingWrite = ((target: string) => {
      fs.writeFileSync(target, '');
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }) as unknown as typeof fs.writeFileSync;
    expect(() =>
      writeRulesFile(file, validateRulesForSave([{ ...RULE, id: 'new' }]).rules, failingWrite),
    ).toThrow('no space left');
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    expect(fs.statSync(file).ino).toBe(before);
  });

  it('writes through a symlink instead of replacing it', () => {
    const dir = makeDir();
    const real = path.join(dir, 'real.json');
    const link = path.join(dir, 'rules.json');
    fs.writeFileSync(real, '[]');
    fs.symlinkSync(real, link);
    writeRulesFile(link, validateRulesForSave([RULE]).rules);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readRulesFile(real).rules).toHaveLength(1);
  });
});
