import { describe, it, expect } from '@jest/globals';

import { summarizeAgentTeams, type AgentTeamSession } from './agent-team-cost.js';

function makeSession(overrides: Partial<AgentTeamSession> = {}): AgentTeamSession {
  return {
    sessionId: 'aaaaaaaa-0000',
    estimatedCostUsd: 1,
    toolCallCount: 10,
    durationMs: 1000,
    startTime: 1000,
    ...overrides,
  };
}

describe('summarizeAgentTeams', () => {
  it('adds the lead, matched by session id prefix, to its teammates', () => {
    const teams = summarizeAgentTeams([
      makeSession({ sessionId: '1a2b3c4d-lead', estimatedCostUsd: 2, toolCallCount: 20 }),
      makeSession({
        sessionId: 'tm-1',
        teamName: 'session-1a2b3c4d',
        teammateName: 'researcher',
        estimatedCostUsd: 0.5,
        toolCallCount: 5,
      }),
      makeSession({
        sessionId: 'tm-2',
        teamName: 'session-1a2b3c4d',
        teammateName: 'coder',
        estimatedCostUsd: 0.25,
        toolCallCount: 7,
        startTime: 2000,
      }),
      makeSession({ sessionId: 'unrelated', estimatedCostUsd: 99 }),
    ]);

    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({
      teamName: 'session-1a2b3c4d',
      leadSessionId: '1a2b3c4d-lead',
      teammateCount: 2,
      totalCostUsd: 2.75,
      totalToolCalls: 32,
    });
    expect(teams[0]!.members.map((m) => [m.sessionId, m.role, m.teammateName])).toEqual([
      ['1a2b3c4d-lead', 'lead', null],
      ['tm-1', 'teammate', 'researcher'],
      ['tm-2', 'teammate', 'coder'],
    ]);
  });

  it('reports a null lead when the lead session is not among the sessions', () => {
    const teams = summarizeAgentTeams([
      makeSession({ sessionId: 'tm-1', teamName: 'session-1a2b3c4d', estimatedCostUsd: 0.5 }),
    ]);
    expect(teams[0]).toMatchObject({ leadSessionId: null, totalCostUsd: 0.5 });
  });

  it('finds the lead by id prefix even when the lead carries the team name too', () => {
    const teams = summarizeAgentTeams([
      makeSession({
        sessionId: '1a2b3c4d-lead',
        teamName: 'session-1a2b3c4d',
        estimatedCostUsd: 2,
      }),
      makeSession({ sessionId: 'tm-1', teamName: 'session-1a2b3c4d', estimatedCostUsd: 1 }),
    ]);
    expect(teams[0]).toMatchObject({
      leadSessionId: '1a2b3c4d-lead',
      teammateCount: 1,
      totalCostUsd: 3,
    });
    expect(teams[0]!.members.map((m) => m.role)).toEqual(['lead', 'teammate']);
  });

  it('keeps an unpriced member null and counts it instead of reporting a zero total as free', () => {
    const teams = summarizeAgentTeams([
      makeSession({ sessionId: 'tm-1', teamName: 'session-1a2b3c4d', estimatedCostUsd: null }),
      makeSession({ sessionId: 'tm-2', teamName: 'session-1a2b3c4d', estimatedCostUsd: null }),
    ]);
    expect(teams[0]).toMatchObject({ totalCostUsd: 0, unpricedSessions: 2 });
    expect(teams[0]!.members.map((m) => m.estimatedCostUsd)).toEqual([null, null]);
  });

  it('ignores a team name without the session- suffix', () => {
    const teams = summarizeAgentTeams([
      makeSession({ sessionId: 'tm-2', teamName: 'custom-team' }),
    ]);
    expect(teams[0]!.leadSessionId).toBeNull();
  });

  it('orders teams by total cost, highest first, and returns [] without teams', () => {
    expect(summarizeAgentTeams([makeSession()])).toEqual([]);
    const teams = summarizeAgentTeams([
      makeSession({ sessionId: 'a', teamName: 'session-aaaaaaaa', estimatedCostUsd: 1 }),
      makeSession({ sessionId: 'b', teamName: 'session-bbbbbbbb', estimatedCostUsd: 5 }),
    ]);
    expect(teams.map((t) => t.teamName)).toEqual(['session-bbbbbbbb', 'session-aaaaaaaa']);
  });
});
