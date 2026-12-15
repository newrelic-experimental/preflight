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

describe('findLeaks capture-time values', () => {
  it('finds an ISO time that is not the fixed fixture time, in any key or string', () => {
    const text = JSON.stringify({
      meta: { at: '2026-12-11T02:44:38.831Z' },
      note: 'ran 2026-12-10T15:15:00Z',
    });
    expect(findLeaks(text, HOME)).toContain('a capture-time timestamp');
  });

  it('accepts the fixed fixture time', () => {
    expect(findLeaks('2027-01-15T08:00:00.100Z', HOME)).toEqual([]);
  });

  it.each([['Dec 11 01:44'], ['Dec 11 at 01:45'], ['Dec  9  2025'], ['Sep 3 12:00']])(
    'finds the file date %s',
    (date) => {
      expect(findLeaks(`-rw-r--r-- 1 501 0 15 ${date} greeting.txt`, HOME)).toContain(
        'a capture-time file date',
      );
    },
  );

  it('accepts the fixed file date', () => {
    expect(findLeaks('-rw-r--r-- 1 user 0 15 Jan 15 08:00 greeting.txt', HOME)).toEqual([]);
  });

  it.each([['User id: 501'], ['uid=501(someone)']])('finds the user id in %s', (text) => {
    expect(findLeaks(text, HOME)).toContain('a user id');
  });
});

describe('findLeaks the account name', () => {
  it.each([
    ['an ls owner column', '-rw-r--r--@ 1 someone  staff  23 Jan 15 08:00 notes.txt'],
    ['a whoami line', 'someone\n'],
    ['a different case', 'Someone owns this'],
  ])('finds the capturing account name in %s', (_form, text) => {
    expect(findLeaks(text, HOME)).toContain('the account name');
  });

  it.each([
    ['a longer word', 'someoneelse and someone-else'],
    ['a dotted name', 'someone.example'],
    ['the fixture account', '-rw-r--r-- 1 user staff 23 Jan 15 08:00 notes.txt'],
  ])('does not take %s for the account name', (_form, text) => {
    expect(findLeaks(text, HOME)).toEqual([]);
  });

  it('has no account name to look for in the fixture home or a short one', () => {
    expect(findLeaks('user owns it', '/home/user')).toEqual([]);
    expect(findLeaks('ab owns it', '/Users/ab')).toEqual([]);
  });
});
