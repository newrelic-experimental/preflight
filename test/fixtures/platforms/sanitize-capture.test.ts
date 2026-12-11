import {
  FIXTURE_HOME_DIR,
  FIXTURE_PROJECT_DIR,
  sanitizeCaptures,
  type RawCapture,
} from './sanitize-capture.js';

const HOME = '/Users/someone';

function makeCapture(payload: Record<string, unknown>, envNames: string[] = []): RawCapture {
  return { argv: [], envNames, stdin: JSON.stringify(payload) };
}

function makeKiroPre(overrides: Record<string, unknown> = {}): RawCapture {
  return makeCapture({
    session_id: 'sess_real-session',
    hook_event_name: 'PreToolUse',
    cwd: '/private/tmp/work',
    tool_name: 'read_file',
    tool_input: { path: '/private/tmp/work/notes.txt' },
    ...overrides,
  });
}

describe('sanitizeCaptures', () => {
  it('replaces the project directory, including its /private-less spelling', () => {
    const { events } = sanitizeCaptures(
      [
        makeKiroPre({
          tool_input: { command: 'cat /tmp/work/a && cat /private/tmp/work/b' },
        }),
      ],
      { platform: 'kiro-cli', homeDir: HOME },
    );
    expect(events[0]!.payload.cwd).toBe(FIXTURE_PROJECT_DIR);
    expect(events[0]!.payload.tool_input).toEqual({
      command: `cat ${FIXTURE_PROJECT_DIR}/a && cat ${FIXTURE_PROJECT_DIR}/b`,
    });
  });

  it('replaces the home directory', () => {
    const { events } = sanitizeCaptures(
      [makeKiroPre({ tool_input: { path: `${HOME}/.config/x` } })],
      { platform: 'kiro-cli', homeDir: HOME },
    );
    expect(events[0]!.payload.tool_input).toEqual({ path: `${FIXTURE_HOME_DIR}/.config/x` });
  });

  it('gives each session one stable placeholder that keeps its prefix', () => {
    const { events } = sanitizeCaptures([makeKiroPre(), makeKiroPre()], {
      platform: 'kiro-cli',
      homeDir: HOME,
    });
    const ids = events.map((e) => e.payload.session_id);
    expect(ids[0]).toBe('sess_00000000-0000-4000-8000-000000000001');
    expect(ids[1]).toBe(ids[0]);
  });

  it('pairs a pre and post call under one placeholder call id', () => {
    const pre = makeCapture({
      sessionId: 'real-session-0001',
      cwd: '/tmp/w',
      toolCallId: 'toolu_abc',
      toolName: 'view',
    });
    const post = makeCapture({
      sessionId: 'real-session-0001',
      cwd: '/tmp/w',
      toolCallId: 'toolu_abc',
      toolName: 'view',
      toolResult: {},
    });
    const { events } = sanitizeCaptures([pre, post], { platform: 'copilot-cli', homeDir: HOME });
    expect(events[0]!.payload.toolCallId).toBe('toolu_fixture-call-0001');
    expect(events[1]!.payload.toolCallId).toBe('toolu_fixture-call-0001');
  });

  it('replaces timestamps with ordered fixed values', () => {
    const a = makeCapture({
      sessionId: 'real-session-0001',
      cwd: '/tmp/w',
      timestamp: 1796915793056,
      prompt: 'p',
    });
    const b = makeCapture({
      sessionId: 'real-session-0001',
      cwd: '/tmp/w',
      timestamp: 1796915799999,
      source: 'new',
    });
    const { events } = sanitizeCaptures([a, b], { platform: 'copilot-cli', homeDir: HOME });
    const [t0, t1] = events.map((e) => e.payload.timestamp as number);
    expect(t1! - t0!).toBe(100);
  });

  it('redacts secrets in free-form strings', () => {
    const { events } = sanitizeCaptures(
      [
        makeKiroPre({
          tool_input: { command: 'export TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
        }),
      ],
      { platform: 'kiro-cli', homeDir: HOME },
    );
    expect(JSON.stringify(events[0]!.payload)).not.toContain('ghp_abcdefghijklmnop');
  });

  it('throws instead of writing a capture with another user home path', () => {
    expect(() =>
      sanitizeCaptures([makeKiroPre({ tool_input: { path: '/Users/other/secret.txt' } })], {
        platform: 'kiro-cli',
        homeDir: HOME,
      }),
    ).toThrow(/user home path/);
  });

  it('throws when the capturing home survives in a Windows spelling', () => {
    expect(() =>
      sanitizeCaptures([makeKiroPre({ tool_input: { path: 'C:\\Users\\someone\\a.txt' } })], {
        platform: 'kiro-cli',
        homeDir: HOME,
      }),
    ).toThrow(/home dir/);
  });

  it('redacts a secret used as an object key', () => {
    const { events } = sanitizeCaptures(
      [makeKiroPre({ tool_input: { ghp_abcdefghijklmnopqrstuvwxyz0123456789: 'x' } })],
      { platform: 'kiro-cli', homeDir: HOME },
    );
    expect(JSON.stringify(events[0]!.payload)).not.toContain('ghp_abcdefghijklmnop');
  });

  it('throws when an email address survives', () => {
    expect(() =>
      sanitizeCaptures(
        [makeKiroPre({ tool_input: { command: 'git config user.email a@b.com' } })],
        {
          platform: 'kiro-cli',
          homeDir: HOME,
        },
      ),
    ).toThrow(/email/);
  });

  it('keeps only env names a detector could key on', () => {
    const capture = makeCapture(
      { session_id: 'real-session-0001', hook_event_name: 'Stop', cwd: '/tmp/w' },
      ['KIRO_SESSION_ID', 'COPILOT_CLI', 'PATH', 'VSCODE_INJECTION'],
    );
    const { hookEnvNames } = sanitizeCaptures([capture], { platform: 'kiro-cli', homeDir: HOME });
    expect(hookEnvNames).toEqual(['COPILOT_CLI', 'KIRO_SESSION_ID']);
  });

  describe('hook labels', () => {
    function copilotHookFor(payload: Record<string, unknown>): string {
      const { events } = sanitizeCaptures(
        [makeCapture({ sessionId: 'real-session-0001', cwd: '/tmp/w', ...payload })],
        { platform: 'copilot-cli', homeDir: HOME },
      );
      return events[0]!.hook;
    }

    it.each([
      [{ prompt: 'p' }, 'userPromptSubmitted'],
      [{ source: 'new' }, 'sessionStart'],
      [{ reason: 'complete' }, 'sessionEnd'],
      [{ toolName: 'view', toolArgs: {} }, 'preToolUse'],
      [{ toolName: 'view', toolArgs: {}, toolResult: {} }, 'postToolUse'],
      [{ toolName: 'view', toolArgs: {}, error: 'nope' }, 'postToolUseFailure'],
    ])('infers the Copilot CLI hook for %j as %s', (payload, expected) => {
      expect(copilotHookFor(payload)).toBe(expected);
    });

    it('reads the hook name off the payload when the platform sends one', () => {
      const result = sanitizeCaptures([makeKiroPre()], { platform: 'kiro-cli', homeDir: HOME });
      expect(result.events[0]!.hook).toBe('PreToolUse');
      expect(result.hookLabelSource).toBe('payload');
    });

    it('marks a capture whose labels were inferred', () => {
      const result = sanitizeCaptures(
        [makeCapture({ sessionId: 'real-session-0001', cwd: '/tmp/w', prompt: 'p' })],
        {
          platform: 'copilot-cli',
          homeDir: HOME,
        },
      );
      expect(result.hookLabelSource).toBe('inferred-from-payload-shape');
    });

    it('throws for a platform with no hook name and no inference rule', () => {
      expect(() =>
        sanitizeCaptures([makeCapture({ session_id: 'real-session-0001', cwd: '/tmp/w' })], {
          platform: 'kiro-cli',
          homeDir: HOME,
        }),
      ).toThrow(/no hook_event_name/);
    });
  });
});
