import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

import type { ToolCallRecord } from '../storage/types.js';
import type { KeyedRecord } from './git-activity-store.js';
import { ActivityStore } from './git-activity-store.js';
import {
  cdSegmentTarget,
  classifyGitSegments,
  ghPrMergeTogglesAuto,
  ghPrUrlRepo,
  PR_STATE_AFTER,
  processGhCommand,
  segmentAssignsGhRepo,
  segmentSuccessFollowsCommand,
  type GitEvent,
} from './git-event-classifier.js';
import { UNATTRIBUTED_WORKSPACE_KEY, WorktreeIdentityResolver } from './git-workspace-identity.js';
import { mcpPrEvent } from './mcp-pr-tools.js';
import { ghSegmentNamesRepo, ghSegmentRepo, prRefOf, type PrRef } from './pr-ref.js';
import { readShell } from './shell-lexer.js';
import type { PrEvent } from './git-efficiency-tracker.js';

/** `sessionId` used for commit records hydrated from `git log` rather than
 *  observed live via a hook. Exported so `reconcileHydratedCommits`
 *  (git-workspace-report.ts) can exclude it from a workspace's
 *  Claude-Code-session count — a hydrated commit didn't come from any
 *  session at all. */
export const GIT_LOG_SESSION_ID = 'git-log';

/** One observed activity, tagged with which workspace (repo+worktree) it
 *  happened in. `kind` discriminates what's meaningful beyond the base
 *  fields — a future coaching check (e.g. "did you build before pushing")
 *  needs `edit`/`verify` activity retained, which the old tracker discarded
 *  at ingest for anything that wasn't a recognized git command. */
export type GitActivityRecord = KeyedRecord & {
  /** The Claude Code session that produced this activity — 'unknown' when
   *  the source ToolCallRecord had none (matches makeRecordId's own
   *  fallback below). Powers "how many sessions touched this workspace"
   *  in the Repos & Worktrees tree, so a click there can deep-link straight
   *  to those exact sessions instead of only approximating by repo name. */
  readonly sessionId: string;
} & (
    | { readonly kind: 'git'; readonly gitEvent: GitEvent }
    | { readonly kind: 'edit'; readonly filePath: string }
    | { readonly kind: 'verify'; readonly verify: 'build' | 'test' }
    | {
        readonly kind: 'pr';
        readonly prEvent: PrEvent;
        /** The PR as `owner/repo#N`, whatever clone the call ran in. Null
         *  when the repo or number isn't known for certain. */
        readonly prRef: PrRef | null;
      }
  );

export class GitActivityRecorder {
  constructor(
    private readonly store: ActivityStore<GitActivityRecord>,
    private readonly identityResolver: WorktreeIdentityResolver,
  ) {}

  /** Mirrors GitEfficiencyTracker.recordToolCall's existing dispatch logic —
   *  ingest file edits, build/test commands, MCP/gh-CLI PR actions, and
   *  classified git commands, turning each into zero or more GitActivityRecord(s)
   *  and pushing them into the store.
   */
  recordToolCall(record: ToolCallRecord): void {
    const cwd = record.cwd as string | undefined;

    // Track file edits (non-git tool calls that modify files)
    if (record.toolName === 'Edit' || record.toolName === 'Write') {
      const filePath = record.filePath as string | undefined;
      if (filePath) {
        this.ingestActivity({
          sessionId: record.sessionId ?? 'unknown',
          kind: 'edit',
          filePath,
          timestamp: record.timestamp,
          recordId: this.makeRecordId(record, 'edit'),
          workspaceKey: this.resolveWorkspaceKey(cwd),
        });
      }
    }

    // Track build/test commands for "verify before push" metric
    if (record.isTestCommand) {
      this.ingestActivity({
        sessionId: record.sessionId ?? 'unknown',
        kind: 'verify',
        verify: 'test',
        timestamp: record.timestamp,
        recordId: this.makeRecordId(record, 'verify-test'),
        workspaceKey: this.resolveWorkspaceKey(cwd),
      });
    }
    if (record.isBuildCommand) {
      this.ingestActivity({
        sessionId: record.sessionId ?? 'unknown',
        kind: 'verify',
        verify: 'build',
        timestamp: record.timestamp,
        recordId: this.makeRecordId(record, 'verify-build'),
        workspaceKey: this.resolveWorkspaceKey(cwd),
      });
    }

    // GitHub MCP PR tool calls (create_pull_request, update_pull_request,
    // merge_pull_request), bare or as Claude Code's mcp__<server>__<tool>.
    // The call names its own owner/repo; the activity is keyed to the cwd's
    // repo, so as on the gh path below a number for a repo that isn't one of
    // the cwd's remotes is dropped.
    const mcpPr = mcpPrEvent(record.toolName, record, record.timestamp);
    if (mcpPr) {
      const prEvent =
        mcpPr.prNumber !== null && this.namesOtherRepo(record.mcpPrRepo, cwd)
          ? { ...mcpPr, prNumber: null }
          : mcpPr;
      // The URL a create returns names its host. A call's own owner and repo
      // don't, so they take the host of the cwd remote that has them.
      const callRepo =
        mcpPr.action === 'create' && record.createdPrRepo !== undefined
          ? record.createdPrRepo
          : typeof record.mcpPrRepo === 'string'
            ? this.identityResolver.qualifyRepoName(record.mcpPrRepo, cwd)
            : undefined;
      this.ingestActivity({
        sessionId: record.sessionId ?? 'unknown',
        kind: 'pr',
        prEvent,
        prRef: prRefOf(callRepo, mcpPr.prNumber),
        timestamp: record.timestamp,
        recordId: this.makeRecordId(record, 'pr-mcp'),
        workspaceKey: this.resolveWorkspaceKey(cwd),
      });
    }

    const rawCommand = record.command as string | undefined;
    if (!rawCommand) return;
    // Classify on the command *minus* any inline script bodies: a heredoc
    // that merely mentions git/gh words is not a git or PR operation.
    const reading = readShell(rawCommand);
    const heredocsUncertain = reading.unclosed || reading.readingsDiffer;
    const { segments } = reading;

    // Track GitHub CLI PR commands. Each segment is checked on its own — a
    // `gh` invocation can be chained before or after a `git` command, or
    // follow a heredoc script on its own newline-separated segment.
    const ghEvents = segments.map((segment) => processGhCommand(segment.trim(), record.timestamp));
    // The PR URL in the output belongs to a create only when there is one.
    const soleCreate = ghEvents.filter((event) => event?.action === 'create').length === 1;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i].trim();
      const parsed = ghEvents[i];
      if (!parsed) continue;
      // A failed `gh pr create`, `merge`, `close` or `reopen` changed
      // nothing, so it doesn't count; nor does a merge that only toggles
      // auto-merge, or a merge, close or reopen whose outcome the command's
      // exit status doesn't show (`gh pr close 5 | tail`, or a Bash call run
      // in the background, which reports success as soon as it starts). A
      // heredoc that never closed hid the rest of the command, and a `<<`
      // whose reading depends on quotes may have, so what follows it is
      // unknown. Every other verb stays real even on failure: `gh pr checks`
      // exits non-zero when checks are failing, and that's still a genuine
      // checks view.
      const state = PR_STATE_AFTER[parsed.action];
      if (state !== undefined && record.success === false) continue;
      if (
        state !== undefined &&
        parsed.action !== 'create' &&
        (record.runInBackground === true ||
          heredocsUncertain ||
          (parsed.action === 'merge' && ghPrMergeTogglesAuto(segment)) ||
          !segmentSuccessFollowsCommand(reading, i))
      ) {
        continue;
      }
      // The activity is keyed to the cwd's repo, so a number that may belong
      // to another repo is dropped. `gh pr create` takes no number; the one
      // it opened comes from its output.
      const captured =
        parsed.action === 'create' && soleCreate ? record.createdPrNumber : undefined;
      const number = parsed.prNumber ?? captured ?? null;
      const urlRepo = ghPrUrlRepo(segment);
      const inCwdRepo =
        number !== null &&
        !(urlRepo !== null && this.namesOtherRepo(urlRepo, cwd)) &&
        !ghSegmentNamesRepo(segment) &&
        !segments.slice(0, i).some((earlier) => this.mayLeaveCwdRepo(earlier.trim(), cwd));
      const prEvent = { ...parsed, prNumber: inCwdRepo ? number : null };
      this.ingestActivity({
        sessionId: record.sessionId ?? 'unknown',
        kind: 'pr',
        prEvent,
        // A create's URL names its repo outright; a merge, close or reopen's
        // repo is the one its PR URL or the segment names, else the one gh
        // picks in the cwd's repo.
        prRef:
          parsed.action === 'create'
            ? prRefOf(record.createdPrRepo, number)
            : state !== undefined
              ? prRefOf(
                  urlRepo ??
                    ghSegmentRepo(segment) ??
                    (inCwdRepo ? this.identityResolver.ghBaseRepoName(cwd) : null),
                  number,
                )
              : null,
        timestamp: record.timestamp,
        // Indexed so a compound command chaining two `gh pr` calls (rare,
        // but possible) doesn't collide on the same recordId.
        recordId: this.makeRecordId(record, `pr-gh-${i}`),
        workspaceKey: this.resolveWorkspaceKey(cwd),
      });
    }

    const resolveRepo = (dir: string | null): string | null =>
      this.identityResolver.resolve(dir)?.repoName ?? null;

    classifyGitSegments(reading, record, resolveRepo).forEach(({ event }, i) => {
      this.ingestActivity({
        sessionId: record.sessionId ?? 'unknown',
        kind: 'git',
        gitEvent: event,
        timestamp: record.timestamp,
        recordId: this.makeRecordId(record, `git-${i}`),
        workspaceKey: this.resolveWorkspaceKey(cwd),
      });
    });
  }

  private ingestActivity(activity: GitActivityRecord): void {
    this.store.ingest(activity);
  }

  /** True when an MCP PR call's `owner/repo` is known and names none of the
   *  cwd repo's remotes. Every remote counts, not just `origin`: in a fork
   *  clone `origin` is the fork while the PR lives in `upstream`. A repo with
   *  no remotes can't contradict the call, which matches the gh path keeping
   *  a number that nothing points elsewhere. */
  private namesOtherRepo(callRepo: string | undefined, cwd: string | undefined): boolean {
    if (callRepo === undefined) return false;
    const remotes = this.identityResolver.remoteRepoNames(cwd);
    return remotes.length > 0 && !remotes.includes(callRepo.toLowerCase());
  }

  /** True when `segment`, run before a gh call, may have pointed that call
   *  at a repo other than the cwd's: it assigns `GH_REPO`, or it is a `cd`
   *  that can't be shown to stay in the cwd's repo. A target that doesn't
   *  exist, such as an unexpanded `"$DIR"`, skips the resolver. The dashboard
   *  builds a fresh resolver per request, so it would spawn git for that
   *  target on every poll. */
  private mayLeaveCwdRepo(segment: string, cwd: string | undefined): boolean {
    if (segmentAssignsGhRepo(segment)) return true;
    const dir = cdSegmentTarget(segment);
    if (dir === null) return false;
    if (!cwd || dir === '') return true;
    const target = resolvePath(cwd, dir);
    if (!existsSync(target)) return true;
    const cwdRepo = this.identityResolver.resolve(cwd)?.repoKey;
    return !cwdRepo || this.identityResolver.resolve(target)?.repoKey !== cwdRepo;
  }

  private resolveWorkspaceKey(cwd: string | undefined): string {
    const identity = this.identityResolver.resolve(cwd);
    if (identity === null) {
      return UNATTRIBUTED_WORKSPACE_KEY;
    }
    // Use repoKey for repo-level identity and worktreeKey for worktree-level
    // tracking. For now, use worktreeKey so each worktree is tracked separately.
    return identity.worktreeKey;
  }

  // `discriminator` is part of the id, not just a label: one ToolCallRecord
  // can legitimately produce several distinct activities (e.g. `npm run
  // build && git commit` is both a 'verify' and a 'git' activity from the
  // SAME record, and a record can even be both isTestCommand AND
  // isBuildCommand at once). Without a discriminator in the id, two such
  // activities would share the same (workspaceKey, recordId) pair and the
  // store's insert-or-ignore dedup would silently drop the second one as a
  // "duplicate" of the first — so this takes a string specific enough to
  // distinguish every activity kind AND sub-kind a single record can
  // produce, not just `GitActivityRecord['kind']`.
  private makeRecordId(record: ToolCallRecord, discriminator: string): string {
    const base =
      record.toolUseId && record.toolUseId.length > 0
        ? record.toolUseId
        : `${record.sessionId ?? 'unknown'}:${record.timestamp}:${record.toolName}`;
    return `${base}:${discriminator}`;
  }
}
