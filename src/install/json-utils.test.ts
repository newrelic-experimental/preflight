import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  chmodSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// Lets a test point homedir() at a chosen path. Defaults to the real home.
let mockHome: string | undefined;
jest.mock('node:os', () => {
  const real = jest.requireActual<typeof import('node:os')>('node:os');
  return { ...real, homedir: () => mockHome ?? real.homedir() };
});

import { readJsonFileStrict, writeJsonFile, errMsg } from './json-utils.js';

let tmpDir: string;

beforeEach(() => {
  // Resolve the real side so the symlink fixtures below do not depend on /var
  // being a symlink.
  tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'nr-json-utils-test-')));
});

afterEach(() => {
  mockHome = undefined;
  jest.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('errMsg', () => {
  it('returns the message for an Error instance', () => {
    expect(errMsg(new Error('boom'))).toBe('boom');
  });

  it('stringifies a non-Error value', () => {
    expect(errMsg('plain string')).toBe('plain string');
  });
});

describe('readJsonFileStrict', () => {
  it('returns an empty object when the file does not exist', () => {
    expect(readJsonFileStrict(join(tmpDir, 'missing.json'))).toEqual({});
  });

  it('parses a valid JSON object', () => {
    const path = join(tmpDir, 'config.json');
    writeFileSync(path, JSON.stringify({ licenseKey: 'NRLIC-x' }));
    expect(readJsonFileStrict(path)).toEqual({ licenseKey: 'NRLIC-x' });
  });

  it('throws when the file contains a JSON array instead of an object', () => {
    const path = join(tmpDir, 'array.json');
    writeFileSync(path, '[1,2,3]');
    expect(() => readJsonFileStrict(path)).toThrow(/Expected a JSON object but got array/);
  });

  it('throws when the file contains a JSON primitive instead of an object', () => {
    const path = join(tmpDir, 'primitive.json');
    writeFileSync(path, '"just a string"');
    expect(() => readJsonFileStrict(path)).toThrow(/Expected a JSON object but got string/);
  });

  it('throws on malformed JSON', () => {
    const path = join(tmpDir, 'broken.json');
    writeFileSync(path, '{not valid');
    expect(() => readJsonFileStrict(path)).toThrow(SyntaxError);
  });
});

describe('writeJsonFile', () => {
  it('writes the file inside the given directory when it is under HOME/cwd', () => {
    const path = join(tmpDir, 'sub', 'config.json');
    // tmpDir is not under HOME or cwd in CI — pass it as additionalAllowedBase
    // so the symlink guard accepts the write, mirroring real callers that pass
    // DEFAULT_STORAGE_PATH.
    writeJsonFile(path, { hello: 'world' }, tmpDir);
    const written = JSON.parse(readFileSync(path, 'utf-8'));
    expect(written).toEqual({ hello: 'world' });
  });

  it('propagates a non-ENOENT realpathSync failure on additionalAllowedBase', () => {
    if (process.getuid?.() === 0) {
      return; // root bypasses permission checks
    }
    const unreadableBase = join(tmpDir, 'unreadable');
    mkdirSync(unreadableBase);
    // Make the directory itself unreadable so realpathSync on a path inside it
    // fails with EACCES rather than ENOENT (it can't even stat the segment).
    chmodSync(unreadableBase, 0o000);
    try {
      expect(() =>
        writeJsonFile(join(tmpDir, 'out.json'), { a: 1 }, join(unreadableBase, 'nested')),
      ).toThrow(/EACCES/);
    } finally {
      chmodSync(unreadableBase, 0o755);
    }
  });

  describe('symlinked base paths', () => {
    it('accepts a write inside a HOME that is reached through a symlink', () => {
      const realHome = join(tmpDir, 'real-home');
      const linkHome = join(tmpDir, 'link-home');
      mkdirSync(realHome);
      symlinkSync(realHome, linkHome);
      mockHome = linkHome;

      const path = join(linkHome, '.copilot', 'hooks', 'preflight.json');
      writeJsonFile(path, { ok: true });

      expect(
        JSON.parse(readFileSync(join(realHome, '.copilot', 'hooks', 'preflight.json'), 'utf-8')),
      ).toEqual({
        ok: true,
      });
    });

    it('still refuses a symlink inside HOME that points outside HOME', () => {
      const realHome = join(tmpDir, 'real-home');
      const linkHome = join(tmpDir, 'link-home');
      const outside = join(tmpDir, 'outside');
      mkdirSync(realHome);
      mkdirSync(outside);
      symlinkSync(realHome, linkHome);
      symlinkSync(outside, join(realHome, 'escape'));
      mockHome = linkHome;

      expect(() => writeJsonFile(join(linkHome, 'escape', 'x.json'), { a: 1 })).toThrow(
        /Refusing to write outside HOME or project root/,
      );
    });

    it('accepts a write inside a project root that is reached through a symlink', () => {
      const realProject = join(tmpDir, 'real-project');
      const linkProject = join(tmpDir, 'link-project');
      mkdirSync(realProject);
      symlinkSync(realProject, linkProject);
      mockHome = join(tmpDir, 'unrelated-home');
      jest.spyOn(process, 'cwd').mockReturnValue(linkProject);

      writeJsonFile(join(linkProject, 'cfg.json'), { ok: true });

      expect(JSON.parse(readFileSync(join(realProject, 'cfg.json'), 'utf-8'))).toEqual({
        ok: true,
      });
    });

    it('still refuses a symlink inside the project root that points outside it', () => {
      const realProject = join(tmpDir, 'real-project');
      const linkProject = join(tmpDir, 'link-project');
      const outside = join(tmpDir, 'outside');
      mkdirSync(realProject);
      mkdirSync(outside);
      symlinkSync(realProject, linkProject);
      symlinkSync(outside, join(realProject, 'escape'));
      mockHome = join(tmpDir, 'unrelated-home');
      jest.spyOn(process, 'cwd').mockReturnValue(linkProject);

      expect(() => writeJsonFile(join(linkProject, 'escape', 'x.json'), { a: 1 })).toThrow(
        /Refusing to write outside HOME or project root/,
      );
    });

    it('writes inside the project root when HOME sits under an unsearchable directory', () => {
      if (process.getuid?.() === 0) {
        return; // root bypasses permission checks
      }
      const locked = join(tmpDir, 'locked');
      const project = join(tmpDir, 'project');
      mkdirSync(join(locked, 'home'), { recursive: true });
      mkdirSync(project);
      mockHome = join(locked, 'home');
      jest.spyOn(process, 'cwd').mockReturnValue(project);
      chmodSync(locked, 0o000);
      try {
        writeJsonFile(join(project, 'e.json'), { ok: true });
      } finally {
        chmodSync(locked, 0o755);
      }

      expect(JSON.parse(readFileSync(join(project, 'e.json'), 'utf-8'))).toEqual({ ok: true });
    });

    it('does not fail on a HOME that does not exist', () => {
      mockHome = join(tmpDir, 'missing-home');

      writeJsonFile(join(tmpDir, 'out.json'), { ok: true }, tmpDir);

      expect(JSON.parse(readFileSync(join(tmpDir, 'out.json'), 'utf-8'))).toEqual({ ok: true });
    });
  });
});
