import type { FullSessionSummary } from '../storage/session-store.js';

const TEAM_PREFIX = 'session-';
const LEAD_ID_PREFIX_LENGTH = 8;

export type AgentTeamSession = Pick<
  FullSessionSummary,
  | 'sessionId'
  | 'teamName'
  | 'teammateName'
  | 'estimatedCostUsd'
  | 'toolCallCount'
  | 'durationMs'
  | 'startTime'
>;

export interface AgentTeamMember {
  readonly sessionId: string;
  readonly role: 'lead' | 'teammate';
  readonly teammateName: string | null;
  readonly estimatedCostUsd: number;
  readonly toolCalls: number;
  readonly durationMs: number;
}

export interface AgentTeamCost {
  readonly teamName: string;
  readonly leadSessionId: string | null;
  readonly teammateCount: number;
  readonly totalCostUsd: number;
  readonly totalToolCalls: number;
  readonly members: readonly AgentTeamMember[];
}

function toMember(s: AgentTeamSession, role: AgentTeamMember['role']): AgentTeamMember {
  return {
    sessionId: s.sessionId,
    role,
    teammateName: role === 'teammate' ? (s.teammateName ?? null) : null,
    estimatedCostUsd: s.estimatedCostUsd ?? 0,
    toolCalls: s.toolCallCount,
    durationMs: s.durationMs,
  };
}

/**
 * Groups teammate sessions by `teamName` and adds the lead, the session whose
 * id starts with the team's `session-<8 chars>` suffix. Only teams with at
 * least one teammate session are reported; `leadSessionId` is null when the
 * lead's session is not among `sessions` (outside the window, or not recorded).
 */
export function summarizeAgentTeams(sessions: readonly AgentTeamSession[]): AgentTeamCost[] {
  const byTeam = new Map<string, AgentTeamSession[]>();
  for (const s of sessions) {
    if (!s.teamName) continue;
    const group = byTeam.get(s.teamName);
    if (group) group.push(s);
    else byTeam.set(s.teamName, [s]);
  }

  const teams: AgentTeamCost[] = [];
  for (const [teamName, teammates] of byTeam) {
    const suffix = teamName.startsWith(TEAM_PREFIX) ? teamName.slice(TEAM_PREFIX.length) : '';
    const lead =
      suffix.length === LEAD_ID_PREFIX_LENGTH
        ? sessions.find((s) => !s.teamName && s.sessionId.startsWith(suffix))
        : undefined;

    const members = [
      ...(lead ? [toMember(lead, 'lead')] : []),
      ...[...teammates]
        .sort((a, b) => a.startTime - b.startTime || a.sessionId.localeCompare(b.sessionId))
        .map((s) => toMember(s, 'teammate')),
    ];
    teams.push({
      teamName,
      leadSessionId: lead?.sessionId ?? null,
      teammateCount: teammates.length,
      totalCostUsd: members.reduce((sum, m) => sum + m.estimatedCostUsd, 0),
      totalToolCalls: members.reduce((sum, m) => sum + m.toolCalls, 0),
      members,
    });
  }
  return teams.sort(
    (a, b) => b.totalCostUsd - a.totalCostUsd || a.teamName.localeCompare(b.teamName),
  );
}
