import {
  FIXTURE_HOME_DIR,
  FIXTURE_PROJECT_DIR,
  FIXTURE_TOOL_HOME,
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

  it('replaces a project directory the payload does not name', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'PreToolUse',
          tool_name: 'read',
          tool_input: { file_path: '/private/tmp/work/notes.txt' },
        }),
      ],
      { platform: 'devin-cli', homeDir: HOME, projectDir: '/tmp/work' },
    );
    expect(events[0]!.payload.tool_input).toEqual({
      file_path: `${FIXTURE_PROJECT_DIR}/notes.txt`,
    });
  });

  it('treats a project directory with a trailing slash like one without', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'PreToolUse',
          tool_name: 'read',
          tool_input: { file_path: '/opt/proj/notes.txt' },
        }),
      ],
      { platform: 'devin-cli', homeDir: HOME, projectDir: '/opt/proj/' },
    );
    expect(events[0]!.payload.tool_input).toEqual({
      file_path: `${FIXTURE_PROJECT_DIR}/notes.txt`,
    });
  });

  it('gives each prompt id one stable placeholder', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({ hook_event_name: 'UserPromptSubmit', prompt_id: 'real-a' }),
        makeCapture({ hook_event_name: 'Stop', prompt_id: 'real-a' }),
        makeCapture({ hook_event_name: 'UserPromptSubmit', prompt_id: 'real-b' }),
      ],
      { platform: 'devin-cli', homeDir: HOME },
    );
    expect(events.map((e) => e.payload.prompt_id)).toEqual([
      'fixture-prompt-0001',
      'fixture-prompt-0001',
      'fixture-prompt-0002',
    ]);
  });

  it('replaces a prompt id that embeds the session id with one prompt placeholder', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'UserPromptSubmit',
          session_id: 'real-session-0001',
          prompt_id: 'real-session-0001########0',
        }),
      ],
      { platform: 'qwen-code', homeDir: HOME },
    );
    expect(events[0]!.payload).toMatchObject({
      session_id: '00000000-0000-4000-8000-000000000001',
      prompt_id: 'fixture-prompt-0001########0',
    });
  });

  it('keeps the agent part of a prompt id, with the ids inside it replaced', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'PreToolUse',
          session_id: 'real-session-0001',
          prompt_id: 'real-session-0001#managed-auto-memory-dreamer-fd45#2',
        }),
        makeCapture({
          hook_event_name: 'PreToolUse',
          session_id: 'real-session-0001',
          agent_id: 'general-purpose-call_abc',
          tool_call_id: 'call_abc',
          prompt_id: 'real-session-0001#general-purpose-call_abc#0',
        }),
      ],
      { platform: 'qwen-code', homeDir: HOME },
    );
    expect(events[0]!.payload.prompt_id).toBe(
      'fixture-prompt-0001#managed-auto-memory-dreamer-fd45#2',
    );
    expect(events[1]!.payload.prompt_id).toBe(
      'fixture-prompt-0002#00000000-0000-4000-8000-000000000002#0',
    );
  });

  it('numbers a UUID that no id key names, the same wherever it appears', () => {
    const other = 'eb8dd569-c828-4fac-a097-595b34c24f81';
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'PostToolUse',
          session_id: 'real-session-0001',
          tool_response: { llmContent: `chats/${other}.jsonl and ${other}` },
        }),
      ],
      { platform: 'qwen-code', homeDir: HOME },
    );
    expect(events[0]!.payload.tool_response).toEqual({
      llmContent:
        'chats/00000000-0000-4000-9000-000000000001.jsonl and 00000000-0000-4000-9000-000000000001',
    });
  });

  it('replaces an agent id that ends with a call id with one placeholder', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'PreToolUse',
          session_id: 'real-session-0001',
          tool_use_id: 'toolu_1',
          tool_call_id: 'call_abc',
        }),
        makeCapture({
          hook_event_name: 'SubagentStart',
          session_id: 'real-session-0001',
          agent_id: 'general-purpose-call_abc',
        }),
      ],
      { platform: 'qwen-code', homeDir: HOME },
    );
    expect(events[0]!.payload.tool_call_id).toMatch(/^call_fixture-call-\d{4}$/);
    expect(events[1]!.payload.agent_id).toBe('00000000-0000-4000-8000-000000000002');
  });

  it('replaces the tool home a payload points into, in either /private spelling', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'Stop',
          cwd: '/opt/proj',
          transcript_path: '/tmp/tool-home/chats/a.jsonl',
          agent_transcript_path: '/private/tmp/tool-home/chats/b.jsonl',
        }),
      ],
      { platform: 'qwen-code', homeDir: HOME, toolHome: '/tmp/tool-home/' },
    );
    expect(events[0]!.payload).toMatchObject({
      transcript_path: `${FIXTURE_TOOL_HOME}/chats/a.jsonl`,
      agent_transcript_path: `${FIXTURE_TOOL_HOME}/chats/b.jsonl`,
    });
  });

  it('replaces a project inside the tool home as the project, not the tool home', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'Stop',
          cwd: '/Users/someone/.copilot/repos/worktrees/project/someone-blue-fox',
          transcript_path: '/Users/someone/.copilot/session-state/s/events.jsonl',
        }),
      ],
      { platform: 'copilot-app', homeDir: HOME, toolHome: '/Users/someone/.copilot' },
    );
    expect(events[0]!.payload).toMatchObject({
      cwd: FIXTURE_PROJECT_DIR,
      transcript_path: `${FIXTURE_TOOL_HOME}/session-state/s/events.jsonl`,
    });
  });

  it('replaces another name of the user wherever it appears, env names included', () => {
    const { events, hookEnvNames } = sanitizeCaptures(
      [
        makeCapture(
          {
            hook_event_name: 'PostToolUse',
            session_id: 'real-session-0001',
            cwd: '/tmp/w',
            tool_result: 'Branch renamed to "OctoLogin-fix-notes".',
          },
          ['COPILOT_GH_ACCOUNT_github_2E_com_octologin'],
        ),
      ],
      { platform: 'copilot-app', homeDir: HOME, scrubNames: ['octologin'] },
    );
    expect(events[0]!.payload.tool_result).toBe('Branch renamed to "user-fix-notes".');
    expect(hookEnvNames).toEqual(['COPILOT_GH_ACCOUNT_github_2E_com_user']);
  });

  it('refuses a name to scrub too short to replace safely, instead of leaving it in', () => {
    expect(() =>
      sanitizeCaptures([makeKiroPre()], {
        platform: 'copilot-app',
        homeDir: HOME,
        scrubNames: ['ab'],
      }),
    ).toThrow(/too short/);
  });

  it('refuses a name to scrub that would corrupt a placeholder', () => {
    expect(() =>
      sanitizeCaptures([makeKiroPre()], {
        platform: 'copilot-app',
        homeDir: HOME,
        scrubNames: ['Work'],
      }),
    ).toThrow(/appears in a fixture placeholder/);
  });

  it('replaces a directory name spelled from the project path with dashes', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'Stop',
          cwd: '/private/tmp/work',
          transcript_path: '/opt/qwen/projects/-private-tmp-work/chats/a.jsonl',
        }),
      ],
      { platform: 'qwen-code', homeDir: HOME },
    );
    expect(events[0]!.payload.transcript_path).toBe(
      '/opt/qwen/projects/-work-project/chats/a.jsonl',
    );
  });

  it('keeps the project dir names a Qwen Code hook saw, but not a Claude Code shell’s own', () => {
    const { hookEnvNames } = sanitizeCaptures(
      [
        makeCapture({ hook_event_name: 'Stop' }, [
          'QWEN_CODE_CLI',
          'GEMINI_PROJECT_DIR',
          'CLAUDE_PROJECT_DIR',
          'CLAUDECODE',
          'CLAUDE_CODE_ENTRYPOINT',
          'PATH',
        ]),
      ],
      { platform: 'qwen-code', homeDir: HOME },
    );
    expect(hookEnvNames).toEqual(['CLAUDE_PROJECT_DIR', 'GEMINI_PROJECT_DIR', 'QWEN_CODE_CLI']);
  });

  it('replaces the project directory as Claude Code spells it, with every non-alphanumeric a dash', () => {
    const { events } = sanitizeCaptures(
      [
        makeCapture({
          hook_event_name: 'Stop',
          cwd: '/private/tmp/cc.ab12/project',
          transcript_path: '/opt/claude/projects/-private-tmp-cc-ab12-project/a.jsonl',
        }),
      ],
      { platform: 'claude-code', homeDir: HOME },
    );
    expect(events[0]!.payload.transcript_path).toBe('/opt/claude/projects/-work-project/a.jsonl');
  });

  it('keeps every CLAUDE name a Claude Code hook saw, except the ones the capture excludes', () => {
    const { hookEnvNames } = sanitizeCaptures(
      [
        makeCapture({ hook_event_name: 'Stop' }, [
          'CLAUDECODE',
          'CLAUDE_CODE_ENTRYPOINT',
          'CLAUDE_CODE_ENABLE_TELEMETRY',
          'CLAUDE_PROJECT_DIR',
          'MCP_CLIENT',
          'PATH',
        ]),
      ],
      { platform: 'claude-code', homeDir: HOME, excludeEnvNames: ['CLAUDE_CODE_ENABLE_TELEMETRY'] },
    );
    expect(hookEnvNames).toEqual([
      'CLAUDECODE',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_PROJECT_DIR',
      'MCP_CLIENT',
    ]);
  });

  it('keeps the DEVIN env names a hook process saw and drops the rest', () => {
    const { hookEnvNames } = sanitizeCaptures(
      [makeCapture({ hook_event_name: 'Stop' }, ['DEVIN_PROJECT_DIR', 'PATH'])],
      { platform: 'devin-cli', homeDir: HOME },
    );
    expect(hookEnvNames).toEqual(['DEVIN_PROJECT_DIR']);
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

  it('replaces an ISO timestamp with an ordered fixed one', () => {
    const a = makeCapture({
      hook_event_name: 'PreToolUse',
      session_id: 'real-session-0001',
      cwd: '/tmp/w',
      timestamp: '2026-12-11T02:44:38.831Z',
    });
    const b = makeCapture({ ...JSON.parse(a.stdin), timestamp: '2026-12-11T02:50:00.000Z' });
    const { events } = sanitizeCaptures([a, b], { platform: 'copilot-cli-pascal', homeDir: HOME });
    expect(events.map((e) => e.payload.timestamp)).toEqual([
      '2027-01-15T08:00:00.000Z',
      '2027-01-15T08:00:00.100Z',
    ]);
  });

  it('replaces the scratch directory a capture ran beside, such as a config home', () => {
    const capture = makeCapture({
      hook_event_name: 'Stop',
      session_id: 'real-session-0001',
      cwd: '/private/tmp/scratch-run/project',
      transcript_path: '/tmp/scratch-run/chome/session-state/real-session-0001/events.jsonl',
    });
    const { events } = sanitizeCaptures([capture], {
      platform: 'copilot-cli-pascal',
      homeDir: HOME,
    });
    expect(events[0]!.payload.transcript_path).toBe(
      '/work/scratch/chome/session-state/00000000-0000-4000-8000-000000000001/events.jsonl',
    );
  });

  it('numbers a subagent session, and the agent ids that name it, as placeholders', () => {
    const parent = makeCapture({
      hook_event_name: 'PreToolUse',
      session_id: 'parent-session-01',
      cwd: '/tmp/w',
    });
    const child = makeCapture({
      hook_event_name: 'PreToolUse',
      session_id: 'child-session-002',
      agent_id: 'child-session-002',
      parent_agent_id: 'parent-session-01',
      cwd: '/tmp/w',
    });
    const { events } = sanitizeCaptures([parent, child], {
      platform: 'copilot-cli-pascal',
      homeDir: HOME,
    });
    expect(events[1]!.payload).toMatchObject({
      session_id: '00000000-0000-4000-8000-000000000002',
      agent_id: '00000000-0000-4000-8000-000000000002',
      parent_agent_id: '00000000-0000-4000-8000-000000000001',
    });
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

  it('replaces the account name inside a Windows spelling of the home', () => {
    const { events } = sanitizeCaptures(
      [makeKiroPre({ tool_input: { path: 'C:\\Users\\someone\\a.txt' } })],
      { platform: 'kiro-cli', homeDir: HOME },
    );
    expect(events[0]!.payload.tool_input).toEqual({ path: 'C:\\Users\\user\\a.txt' });
  });

  it('throws when the capturing home survives in a spelling the scrub cannot reach', () => {
    expect(() =>
      sanitizeCaptures([makeKiroPre({ tool_input: { path: '%2FUsers%2Fsomeone%2Fa.txt' } })], {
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

    it('takes the event the recorder was registered under when the payload names none', () => {
      const result = sanitizeCaptures(
        [
          makeKiroPre(),
          {
            argv: ['SubagentStart'],
            envNames: [],
            stdin: JSON.stringify({ sessionId: 'sess_real-session', cwd: '/private/tmp/work' }),
          },
        ],
        { platform: 'copilot-app', homeDir: HOME },
      );
      expect(result.events.map((e) => e.hook)).toEqual(['PreToolUse', 'SubagentStart']);
      expect(result.hookLabelSource).toBe('hook-command');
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

describe('sanitizeCaptures the account name a tool printed', () => {
  it('replaces the owner column of an ls listing with the fixture account', () => {
    const capture = makeCapture({
      hook_event_name: 'PostToolUse',
      session_id: 'real-session-0001',
      cwd: '/tmp/w',
      tool_response:
        'drwxr-xr-x@ 4 someone  staff  128 Dec 11 01:44 .\n-rw-r--r--@ 1 someone  staff  23 Dec 11 01:44 notes.txt',
    });
    const { events } = sanitizeCaptures([capture], { platform: 'kiro-cli', homeDir: HOME });
    expect(events[0]!.payload.tool_response).toBe(
      'drwxr-xr-x@ 4 user  staff  128 Jan 15 08:00 .\n-rw-r--r--@ 1 user  staff  23 Jan 15 08:00 notes.txt',
    );
  });
});

describe('sanitizeCaptures an opencode plugin event', () => {
  // A plugin gets `{input, output}` with no event name and its ids inside `input`.
  const makeEvent = (hook: string, output: Record<string, unknown>): RawCapture => ({
    argv: [hook],
    envNames: ['OPENCODE', 'OPENCODE_PID', 'AGENT', 'PATH'],
    stdin: JSON.stringify({
      input: { tool: 'task', sessionID: 'ses_parentReal', callID: 'call_realcall' },
      output,
    }),
  });

  it('replaces the ids inside input, and the same ids anywhere in the output', () => {
    const { events } = sanitizeCaptures(
      [
        makeEvent('tool.execute.before', { args: { prompt: 'x' } }),
        makeEvent('tool.execute.after', {
          metadata: { parentSessionId: 'ses_parentReal' },
          output: '<task id="ses_parentReal">',
        }),
      ],
      { platform: 'opencode', homeDir: HOME },
    );
    expect(events.map((e) => e.hook)).toEqual(['tool.execute.before', 'tool.execute.after']);
    expect(events[1]!.payload).toEqual({
      input: {
        tool: 'task',
        sessionID: 'ses_00000000-0000-4000-8000-000000000001',
        callID: 'call_fixture-call-0001',
      },
      output: {
        metadata: { parentSessionId: 'ses_00000000-0000-4000-8000-000000000001' },
        output: '<task id="ses_00000000-0000-4000-8000-000000000001">',
      },
    });
  });

  it('replaces the session a task subagent ran in when none of its own calls names it', () => {
    const { events } = sanitizeCaptures(
      [
        makeEvent('tool.execute.after', {
          metadata: { parentSessionId: 'ses_parentReal', sessionId: 'ses_childReal' },
          output: '<task id="ses_childReal" state="completed">',
        }),
      ],
      { platform: 'opencode', homeDir: HOME },
    );
    expect(JSON.stringify(events)).not.toContain('ses_childReal');
    expect(events[0]!.payload.output).toEqual({
      metadata: {
        parentSessionId: 'ses_00000000-0000-4000-8000-000000000001',
        sessionId: 'ses_00000000-0000-4000-8000-000000000002',
      },
      output: '<task id="ses_00000000-0000-4000-8000-000000000002" state="completed">',
    });
  });

  it('keeps the OPENCODE env names, and not a generic one such as AGENT', () => {
    const { hookEnvNames } = sanitizeCaptures([makeEvent('tool.execute.before', {})], {
      platform: 'opencode',
      homeDir: HOME,
    });
    expect(hookEnvNames).toEqual(['OPENCODE', 'OPENCODE_PID']);
  });

  // Kilo CLI is a fork of opencode and sets OPENCODE alongside its own names.
  it('keeps the KILO and KILOCODE env names of a Kilo plugin event', () => {
    const { hookEnvNames } = sanitizeCaptures(
      [
        {
          ...makeEvent('tool.execute.before', {}),
          envNames: ['AGENT', 'KILO', 'KILOCODE_VERSION', 'KILO_PID', 'OPENCODE', 'PATH'],
        },
      ],
      { platform: 'kilocode', homeDir: HOME },
    );
    expect(hookEnvNames).toEqual(['KILO', 'KILOCODE_VERSION', 'KILO_PID', 'OPENCODE']);
  });
});

describe('sanitizeCaptures a Pi extension event', () => {
  // The event names no hook and holds no session id, so the recorder adds the one ctx reports.
  const capture: RawCapture = {
    argv: ['tool_result'],
    envNames: ['AI_AGENT', 'PATH', 'PI_CODING_AGENT', 'PI_CODING_AGENT_DIR'],
    stdin: JSON.stringify({
      event: {
        type: 'tool_result',
        toolName: 'read',
        toolCallId: 'call_realcall',
        input: { path: 'notes.txt' },
        isError: false,
      },
      sessionId: '01a2c65c-0f56-7273-bc10-218ace07236f',
    }),
  };

  it('replaces the session id and the tool call id inside the event', () => {
    const { events, hookLabelSource } = sanitizeCaptures([capture], {
      platform: 'pi',
      homeDir: HOME,
    });
    expect(hookLabelSource).toBe('hook-command');
    expect(events[0]).toEqual({
      hook: 'tool_result',
      payload: {
        event: {
          type: 'tool_result',
          toolName: 'read',
          toolCallId: 'call_fixture-call-0001',
          input: { path: 'notes.txt' },
          isError: false,
        },
        sessionId: '00000000-0000-4000-8000-000000000001',
      },
    });
  });

  it('keeps the PI_ env names, and not a generic one such as AI_AGENT', () => {
    const { hookEnvNames } = sanitizeCaptures([capture], { platform: 'pi', homeDir: HOME });
    expect(hookEnvNames).toEqual(['PI_CODING_AGENT', 'PI_CODING_AGENT_DIR']);
  });
});

describe('sanitizeCaptures output a tool printed', () => {
  it('replaces times, file dates and the user id inside a tool response', () => {
    const capture = makeCapture({
      hook_event_name: 'PostToolUse',
      session_id: 'real-session-0001',
      cwd: '/tmp/w',
      tool_response: {
        items: [
          {
            Text: 'User id: 501\n-rw-r--r-- 1 501 0 15 Dec 11 01:44 /tmp/w/a.txt\nran at 2026-12-11T01:45:00Z',
          },
        ],
      },
    });
    const { events } = sanitizeCaptures([capture], { platform: 'kiro-cli-v2', homeDir: HOME });
    expect(JSON.stringify(events[0]!.payload)).toBe(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: '00000000-0000-4000-8000-000000000001',
        cwd: '/work/project',
        tool_response: {
          items: [
            {
              Text: 'User id: <uid>\n-rw-r--r-- 1 501 0 15 Jan 15 08:00 /work/project/a.txt\nran at 2027-01-15T08:00:00.000Z',
            },
          ],
        },
      }),
    );
  });
});
