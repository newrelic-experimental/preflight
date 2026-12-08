import { beforeAll, describe, it, expect } from '@jest/globals';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SessionStore } from './storage/session-store.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('a call whose outcome is amended after it was counted', () => {
  const dist = resolve(__dirname, '..', 'dist');

  beforeAll(() => {
    if (!existsSync(join(dist, 'index.js'))) {
      execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
    }
  }, 120_000);

  it.each([['--stdio'], ['--local']])(
    'saves the final outcome in the timeline and the quality signals (%s)',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'nr-tool-amend-'));
      const home = join(root, 'home');
      const store = join(root, 'store');
      const sid = randomUUID();
      const projects = join(home, '.claude', 'projects', '-tmp-tool-amend');
      mkdirSync(projects, { recursive: true });
      mkdirSync(store, { recursive: true });
      mkdirSync(join(root, 'job'), { recursive: true });
      writeFileSync(
        join(root, 'job', 'state.json'),
        JSON.stringify({ linkScanPath: join(projects, `${sid}.jsonl`) }),
      );
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEW_RELIC_AI_MCP_STORAGE_PATH: store,
        DOTENV_CONFIG_PATH: join(root, '.env'),
        NR_AI_MODE: 'local',
        NR_AI_DASHBOARD_PORT: '0',
        NR_AI_SESSION_PERSIST_INTERVAL_MS: '200',
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_JOB_DIR: join(root, 'job'),
      };
      const hook = (event: string, toolUseId: string, tool: string, extra: object) => {
        const input =
          tool === 'Bash'
            ? { command: 'npm test' }
            : { file_path: '/tmp/tool-amend/a.ts', old_string: 'a', new_string: 'b' };
        const r = spawnSync(process.execPath, [join(dist, 'hooks', 'collector-script.js')], {
          input: JSON.stringify({
            hook_event_name: event,
            session_id: sid,
            tool_name: tool,
            tool_input: input,
            tool_use_id: toolUseId,
            cwd: '/tmp/tool-amend',
            permission_mode: 'default',
            ...extra,
          }),
          env,
        });
        expect(r.status).toBe(0);
      };
      const failure = { error: 'Command exited with non-zero status code 1', is_interrupt: false };
      const success = { tool_response: { success: true, stdout: '', exit_code: 0 } };

      const child = spawn(process.execPath, [join(dist, 'index.js'), mode], {
        env,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      const exited = new Promise((r) => child.once('exit', r));
      try {
        if (mode === '--stdio') {
          child.stdin.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'tool-amend-test', version: '1' },
              },
            }) + '\n',
          );
        }
        await sleep(4000);
        for (const tool of ['Bash', 'Edit']) {
          const id = `toolu_${tool}_${sid}`;
          hook('PreToolUse', id, tool, {});
          hook('PostToolUse', id, tool, success);
        }
        await sleep(1500);
        for (const tool of ['Bash', 'Edit', 'Bash']) {
          hook('PostToolUseFailure', `toolu_${tool}_${sid}`, tool, failure);
        }
        await sleep(1500);
      } finally {
        child.kill('SIGTERM');
        await exited;
      }

      try {
        const saved = new SessionStore({ storagePath: store }).loadSession(sid);
        expect({
          toolCallCount: saved?.toolCallCount,
          timeline: saved?.timeline?.map((e) => [e.toolName, e.success]),
          quality: saved?.qualityProxy,
        }).toEqual({
          toolCallCount: 2,
          timeline: [
            ['Bash', false],
            ['Edit', false],
          ],
          quality: {
            totalSignals: 2,
            diffApplyCleanCount: 0,
            diffFailCount: 1,
            testPassCount: 0,
            testFailCount: 1,
            backtrackCount: 0,
            selfCorrectionCount: 0,
          },
        });
        if (mode === '--stdio') {
          expect([saved?.testRunCount, saved?.testPassCount]).toEqual([1, 0]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
