import { findLeaks } from './leak-checks.js';

const HOME = '/Users/someone';

describe('findLeaks', () => {
  it('finds nothing in text that uses only the fixture paths', () => {
    const text = JSON.stringify({ cwd: '/work/project', path: '/home/user/.config/x' });
    expect(findLeaks(text, HOME)).toEqual([]);
  });

  it.each([
    ['plain', '/Users/someone/notes.txt'],
    ['JSON-escaped slashes', '\\/Users\\/someone\\/notes.txt'],
    ['Windows', 'C:\\Users\\someone\\notes.txt'],
    ['JSON-escaped Windows', 'C:\\\\Users\\\\someone\\\\notes.txt'],
    ['URL-encoded', '%2FUsers%2Fsomeone%2Fnotes.txt'],
    ['upper case', '/USERS/SOMEONE/notes.txt'],
  ])('finds the capturing user home in its %s form', (_form, path) => {
    expect(findLeaks(JSON.stringify({ path }), HOME)).toContain(`home dir ${HOME}`);
  });

  it.each([
    ['plain', '/Users/other/notes.txt'],
    ['Linux', '/home/other/notes.txt'],
    ['Windows', 'D:\\Users\\other\\notes.txt'],
    ['URL-encoded', '%2Fhome%2Fother%2Fnotes.txt'],
  ])('finds another user home in its %s form', (_form, path) => {
    expect(findLeaks(JSON.stringify({ path }), HOME)).toContain('a user home path');
  });

  it.each([
    ['/tmp/pf-capture/chome/session-state/x/events.jsonl'],
    ['/private/tmp/pf-capture/proj'],
    ['/var/folders/ab/cd/T/session'],
  ])('finds a temporary directory path %s', (path) => {
    expect(findLeaks(JSON.stringify({ path }), HOME)).toContain('a temporary directory path');
  });

  it('does not take a path that merely contains "tmp" for a temp directory', () => {
    expect(findLeaks('/work/project/tmp/out.txt and /work/scratch/tmpfile', HOME)).toEqual([]);
  });

  it('finds an email address', () => {
    expect(findLeaks('git config user.email a@b.com', HOME)).toContain('an email address');
  });

  it('reads a stray percent sign as text instead of throwing', () => {
    expect(findLeaks('100% done in /work/project', HOME)).toEqual([]);
  });
});
