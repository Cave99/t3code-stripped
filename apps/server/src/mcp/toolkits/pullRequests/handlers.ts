import {
  threadPullRequestsOf,
  threadPullRequestKeysEqual,
} from "@t3tools/shared/threadPullRequests";
import {
  CommandId,
  NonNegativeInt,
  pullRequestHostOf,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type PullRequestActivity,
  type PullRequestCheck,
  PullRequestListCursors,
  type PullRequestRef,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewThread,
  type PullRequestWatchUntil,
  type SourceControlProviderKind,
  type ThreadId,
  type ThreadPullRequestLink,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { changeRequestUrlFor, parseChangeRequestUrl } from "@t3tools/shared/changeRequestUrl";
import { sourceControlRepositorySelector } from "@t3tools/shared/sourceControl";
import {
  normalizeThreadPullRequestKey,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as GitManager from "../../../git/GitManager.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import { reviewPositionInPatch } from "../../../pullRequest/pullRequestReviewPosition.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  CHILD_PULL_REQUEST_REPORT_NEXT,
  type ListThreadPullRequestsResult,
  PullRequestBranchHasNoneError,
  PullRequestCursorInvalidError,
  PullRequestForgeError,
  PullRequestNothingToDoError,
  type PullRequestReadSection,
  type ReadPullRequestResult,
  type ReviewLineComment,
  type ThreadPullRequestInput,
  PullRequestLinkFailedError,
  PullRequestUrlInvalidError,
  PullRequestTargetIncompleteError,
  PullRequestHostRequiredError,
  PullRequestUnlinkFailedError,
  PullRequestListFailedError,
  MERGED_WATCH_NEXT,
  type PullRequestTargetInput,
  PullRequestWatchFailedError,
  PullRequestWatchFromSubagentError,
  PullRequestThreadNotFoundError,
  PullRequestsToolkit,
  type ThreadPullRequestEntry,
} from "./tools.ts";

const ReadCursor = Schema.Union([
  Schema.Struct({ diff: TrimmedNonEmptyString }),
  // Null marks a list the read did not ask for.
  Schema.Struct({
    threads: Schema.NullOr(NonNegativeInt),
    comments: Schema.NullOr(NonNegativeInt),
    includeResolved: Schema.Boolean,
  }),
]);
type ReadCursor = typeof ReadCursor.Type;

const encodeReadCursorJson = Schema.encodeSync(Schema.fromJsonString(ReadCursor));
const encodeListCursorsJson = Schema.encodeSync(Schema.fromJsonString(PullRequestListCursors));
const decodeReadCursorJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ReadCursor));
const decodeListCursorsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestListCursors),
);

/** Cursors are opaque to the agent: base64url JSON this toolkit alone writes and reads. */
const decodeCursor = <A, E>(cursor: string, decode: (text: string) => Effect.Effect<A, E>) =>
  Effect.fromResult(Encoding.decodeBase64UrlString(cursor)).pipe(
    Effect.flatMap(decode),
    Effect.mapError(() => new PullRequestCursorInvalidError({})),
  );

const readCursors = {
  encode: (value: ReadCursor) => Encoding.encodeBase64Url(encodeReadCursorJson(value)),
  decode: (cursor: string) => decodeCursor(cursor, decodeReadCursorJson),
};

const listCursors = {
  encode: (value: PullRequestListCursors) => Encoding.encodeBase64Url(encodeListCursorsJson(value)),
  decode: (cursor: string) => decodeCursor(cursor, decodeListCursorsJson),
};

/** Keeps one conversation page near the size of a capped CI log. */
const CONVERSATION_PAGE_CHARS = 32_000;
const THREAD_COMMENT_PAGES = 4;
/** Diff pages searched for review comment lines; a PR past this is too big to review by line. */
const REVIEW_DIFF_PAGES = 10;
const OWNER_REPO = /^[^/\s]+\/[^/\s]+$/;

function conversationPage(
  activity: PullRequestActivity,
  start: { readonly threads: number | null; readonly comments: number | null },
  includeResolved: boolean,
) {
  // Offsets index the unfiltered lists, whose order resolving a thread does not change.
  const { reviewThreads, comments } = activity;
  const pageThreads: Array<PullRequestReviewThread> = [];
  const pageComments: Array<PullRequestActivity["comments"][number]> = [];
  let size = 0;
  let thread = start.threads === null ? null : Math.min(start.threads, reviewThreads.length);
  let comment = start.comments === null ? null : Math.min(start.comments, comments.length);
  const fits = (item: unknown) => {
    const next = size + JSON.stringify(item).length;
    if (next > CONVERSATION_PAGE_CHARS && pageThreads.length + pageComments.length > 0) {
      return false;
    }
    size = next;
    return true;
  };
  // Review threads come first: they hold the feedback an agent acts on.
  while (thread !== null && thread < reviewThreads.length) {
    const next = reviewThreads[thread]!;
    if (includeResolved || !next.isResolved) {
      if (!fits(next)) break;
      pageThreads.push(next);
    }
    thread += 1;
  }
  const threadsDone = thread === null || thread === reviewThreads.length;
  if (threadsDone) {
    while (comment !== null && comment < comments.length && fits(comments[comment])) {
      pageComments.push(comments[comment++]!);
    }
  }
  const done = threadsDone && (comment === null || comment === comments.length);
  return {
    threads: pageThreads,
    comments: pageComments,
    next: done ? null : { threads: thread, comments: comment, includeResolved },
  };
}

function checksSummary(checks: ReadonlyArray<PullRequestCheck>) {
  let passed = 0;
  let pending = 0;
  let incomplete = false;
  const failed: Array<string> = [];
  for (const check of checks) {
    if (check.placeholder === true) incomplete = true;
    else if (check.status === "failure" || check.status === "cancelled") failed.push(check.name);
    else if (check.status === "pending" || check.status === "action-required") pending += 1;
    else passed += 1;
  }
  return { passed, pending, failed, ...(incomplete ? { incomplete: true as const } : {}) };
}

interface ResolvedTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

/** The project's host and provider supply defaults for a repository-and-number input. */
function projectHostAndProvider(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly kind: SourceControlProviderKind | null;
} {
  const identity = project?.repositoryIdentity;
  const kind = (identity?.provider as SourceControlProviderKind | undefined) ?? null;
  if (!identity || kind === null) return { host: null, kind: null };
  return {
    host: pullRequestHostOf(identity, kind),
    kind,
  };
}

/**
 * Turns whichever shape the agent passed into one host-level identity. A URL
 * wins outright; otherwise the repository and number are completed with the
 * thread's project host, which is where an agent working in that checkout
 * almost always opened the pull request.
 */
const resolveTarget = Effect.fn("PullRequestsToolkit.resolveTarget")(function* (
  input: PullRequestTargetInput,
  project: OrchestrationProjectShell | undefined,
) {
  if (input.url !== undefined) {
    const parsed = parseChangeRequestUrl(input.url);
    if (parsed === null) {
      return yield* new PullRequestUrlInvalidError({});
    }
    return { ...normalizeThreadPullRequestKey(parsed), url: input.url } satisfies ResolvedTarget;
  }
  if (input.repository === undefined || input.number === undefined) {
    return yield* new PullRequestTargetIncompleteError({});
  }
  const projectHost = projectHostAndProvider(project);
  const host = (input.host ?? projectHost.host)?.toLowerCase();
  if (host === undefined) {
    return yield* new PullRequestHostRequiredError({});
  }
  const repository = input.repository.toLowerCase();
  const url =
    changeRequestUrlFor(
      // The project's kind only describes its own host; another host gets no URL guess.
      host === projectHost.host ? projectHost.kind : null,
      host,
      repository,
      input.number,
    ) ?? `https://${host}/${repository}/pull/${input.number}`;
  return {
    ...normalizeThreadPullRequestKey({ host, repository, number: input.number, url }),
    url,
  } satisfies ResolvedTarget;
});

function entryOf(
  link: ThreadPullRequestLink,
  chains: ReturnType<typeof resolveThreadPullRequestChains>,
): ThreadPullRequestEntry {
  const key = threadPullRequestKeyOf(link);
  let stack: ThreadPullRequestEntry["stack"] = null;
  for (const chain of chains) {
    if (chain.layers.length < 2) continue;
    const index = chain.layers.findIndex((layer) => threadPullRequestKeyOf(layer) === key);
    if (index !== -1) {
      stack = { kind: chain.kind, position: index + 1, size: chain.layers.length };
      break;
    }
  }
  return {
    host: normalizeThreadPullRequestKey(link).host,
    repository: link.repository,
    number: link.number,
    url: link.url,
    source: link.source,
    watching: link.watch !== undefined,
    state: link.snapshot?.state ?? null,
    title: link.snapshot?.title ?? null,
    headBranch: link.snapshot?.headBranch ?? null,
    baseBranch: link.snapshot?.baseBranch ?? null,
    isDraft: link.snapshot?.isDraft ?? null,
    stack,
  };
}

/** What the tools report from a thread shell; exported so the shape is testable without a layer. */
export function listThreadPullRequests(
  thread: Pick<OrchestrationV2ThreadShell, "pullRequests">,
): ListThreadPullRequestsResult {
  const chains = resolveThreadPullRequestChains(thread.pullRequests ?? []);
  return {
    pullRequests: visibleThreadPullRequests(thread.pullRequests ?? []).map((link) =>
      entryOf(link, chains),
    ),
    chains: chains.map((chain) => ({
      kind: chain.kind,
      numbers: chain.layers.map((layer) => layer.number),
    })),
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const git = yield* GitManager.GitManager;

  const projects = yield* ProjectService.ProjectService;
  const crypto = yield* Crypto.Crypto;

  const commandId = (tag: string, threadId: ThreadId) =>
    crypto.randomUUIDv4.pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:${tag}:${threadId}:${uuid}`)),
    );

  const requireThread = Effect.fn("PullRequestsToolkit.requireThread")(function* (
    Failure:
      | typeof PullRequestLinkFailedError
      | typeof PullRequestUnlinkFailedError
      | typeof PullRequestListFailedError
      | typeof PullRequestWatchFailedError
      | typeof PullRequestForgeError,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const thread = yield* engine
      .getThreadShell(scope.threadId)
      .pipe(Effect.map(Option.fromNullishOr))
      .pipe(Effect.mapError((cause) => new Failure({ cause })));
    if (Option.isNone(thread)) {
      return yield* new PullRequestThreadNotFoundError({ threadId: scope.threadId });
    }
    return thread.value;
  });

  const projectOf = (
    thread: OrchestrationV2ThreadShell,
    Failure:
      | typeof PullRequestLinkFailedError
      | typeof PullRequestUnlinkFailedError
      | typeof PullRequestWatchFailedError
      | typeof PullRequestForgeError,
  ) =>
    projects.getShell(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError((cause) => new Failure({ cause })),
    );

  const dispatchFailure =
    (
      Failure:
        | typeof PullRequestLinkFailedError
        | typeof PullRequestUnlinkFailedError
        | typeof PullRequestWatchFailedError,
    ) =>
    <E>(
      cause: Cause.Cause<E>,
    ): Effect.Effect<
      never,
      PullRequestLinkFailedError | PullRequestUnlinkFailedError | PullRequestWatchFailedError
    > =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(new Failure({ cause }));

  /**
   * Starts or stops a watch. One command links an unlinked pull request and watches it, and the
   * result reports the state the thread holds afterwards.
   */
  const setWatching = Effect.fn("PullRequestsToolkit.setWatching")(function* (
    input: PullRequestTargetInput & { readonly until?: PullRequestWatchUntil | undefined },
    watching: boolean,
  ) {
    const thread = yield* requireThread(PullRequestWatchFailedError);
    const project = yield* projectOf(thread, PullRequestWatchFailedError);
    const target = yield* resolveTarget(input, project);
    const watchedLink = (shell: OrchestrationV2ThreadShell) =>
      threadPullRequestsOf(shell).find(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      );
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      return yield* new PullRequestWatchFromSubagentError();
    }
    const before = watchedLink(thread);
    // A merged pull request cannot reopen. A closed one can, and its saved state may be stale,
    // so the watch starts and its first read ends it if the host still says closed.
    // A watch on a merged PR could only report that it merged, so report it now instead.
    if (watching && before?.snapshot?.state === "merged") {
      return {
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        watching: false,
        wasWatching: before.watch !== undefined,
        state: "merged" as const,
        next: MERGED_WATCH_NEXT,
      };
    }
    yield* engine
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: yield* commandId("mcp-pr-watch", thread.id),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
        watching,
        ...(watching ? { link: { url: target.url, source: "agent" as const } } : {}),
        ...(watching && input.until !== undefined && { until: input.until }),
      })
      .pipe(Effect.catchCause(dispatchFailure(PullRequestWatchFailedError)));
    const after = yield* requireThread(PullRequestWatchFailedError);
    return {
      host: target.host,
      repository: target.repository,
      number: target.number,
      url: target.url,
      watching: watchedLink(after)?.watch !== undefined,
      wasWatching: before?.watch !== undefined,
    };
  });

  const forgeFailure = (error: { readonly message: string }) =>
    new PullRequestForgeError({ detail: error.message, cause: error });

  /** A login or org/team, matched to the host's own reviewer id. */
  const reviewerNamed = (ref: PullRequestRef, name: string) =>
    pullRequests.reviewerCandidates(ref).pipe(
      Effect.mapError(forgeFailure),
      Effect.flatMap(({ candidates }) => {
        const wanted = name.toLowerCase();
        const match = candidates.find(
          (candidate) =>
            candidate.login.toLowerCase() === wanted || candidate.id.toLowerCase() === wanted,
        );
        return match === undefined
          ? Effect.fail(
              new PullRequestForgeError({
                detail: `No reviewer named ${name} can be requested on this PR.`,
              }),
            )
          : Effect.succeed({ id: match.id, kind: match.kind });
      }),
    );

  /** Line comments placed by the PR's diff, which says whether each line was added, removed, or kept. */
  const reviewComments = Effect.fn("PullRequestsToolkit.reviewComments")(function* (
    ref: PullRequestRef,
    comments: ReadonlyArray<ReviewLineComment>,
  ) {
    const placed = new Map<ReviewLineComment, PullRequestReviewCommentDraft>();
    const unplaced = () => comments.filter((comment) => !placed.has(comment));
    let cursor: string | undefined;
    for (let page = 0; page < REVIEW_DIFF_PAGES && unplaced().length > 0; page += 1) {
      const diff = yield* pullRequests
        .diff({ ...ref, ...(cursor === undefined ? {} : { cursor }) })
        .pipe(Effect.mapError(forgeFailure));
      for (const comment of unplaced()) {
        const found = reviewPositionInPatch(
          diff.patch,
          comment.path,
          comment.line,
          comment.side ?? "new",
        );
        if (found === null) continue;
        placed.set(comment, {
          path: comment.path,
          ...(found.oldPath === undefined ? {} : { oldPath: found.oldPath }),
          position: found.position,
          body: comment.body,
        });
      }
      if (diff.nextCursor === null) break;
      cursor = diff.nextCursor;
    }
    const missing = unplaced()[0];
    if (missing !== undefined) {
      return yield* new PullRequestForgeError({
        detail: `${missing.path} line ${missing.line} (${missing.side ?? "new"} side) is not in this PR's diff. Comment on a changed line or one shown around it.`,
      });
    }
    return comments.map((comment) => placed.get(comment)!);
  });

  /** The thread's checkout, its project, and the PR the input names (default: the branch's). */
  const locate = Effect.fn("PullRequestsToolkit.locate")(function* (input: ThreadPullRequestInput) {
    const thread = yield* requireThread(PullRequestForgeError);
    const project = yield* projectOf(thread, PullRequestForgeError);
    if (project === undefined) {
      return yield* new PullRequestForgeError({ detail: "This thread's project was not found." });
    }
    // Status sync sets branchPullRequest later, so a PR this thread just opened counts too,
    // unless it is another branch's.
    const opened =
      thread.branchPullRequest === null || thread.branchPullRequest === undefined
        ? threadPullRequestsOf(thread).findLast(
            (link) =>
              link.source === "created" &&
              (link.snapshot === null || link.snapshot.headBranch === thread.branch),
          )
        : undefined;
    const branchPullRequest = thread.branchPullRequest ?? opened ?? null;
    const named =
      input.number !== undefined
        ? {
            number: input.number,
            repository:
              input.repository ??
              sourceControlRepositorySelector(project.repositoryIdentity) ??
              undefined,
          }
        : branchPullRequest === null
          ? null
          : { number: branchPullRequest.number, repository: branchPullRequest.repository };
    if (named === null) return yield* new PullRequestBranchHasNoneError();
    if (named.repository === undefined) {
      return yield* new PullRequestForgeError({
        detail: "This thread's project has no GitHub repository. Pass repository as owner/repo.",
      });
    }
    if (!OWNER_REPO.test(named.repository)) {
      return yield* new PullRequestForgeError({
        detail: `repository must be owner/repo, not ${named.repository}.`,
      });
    }
    const target = yield* resolveTarget(
      { number: named.number, repository: named.repository },
      project,
    );
    const ref: PullRequestRef = {
      projectId: project.id,
      host: target.host,
      repository: target.repository,
      number: target.number,
    };
    if (input.number === undefined && opened !== undefined && opened.snapshot === null) {
      // Not synced yet, so only the host knows which branch it was opened from.
      const summary = yield* pullRequests.summary(ref).pipe(Effect.mapError(forgeFailure));
      if (summary.headBranch !== thread.branch) return yield* new PullRequestBranchHasNoneError();
    }
    return { thread, project, target, ref };
  });

  const identityOf = (target: ResolvedTarget) => ({
    host: target.host,
    repository: target.repository,
    number: target.number,
    url: target.url,
  });

  /** The thread's comments past its first page, when the host pages them. */
  const restOfThread = Effect.fn("PullRequestsToolkit.restOfThread")(function* (
    ref: PullRequestRef,
    thread: PullRequestReviewThread,
  ) {
    const comments: Array<PullRequestReviewThread["comments"][number]> = [];
    let cursor = thread.nextCommentsCursor;
    for (let page = 0; cursor !== undefined && page < THREAD_COMMENT_PAGES; page += 1) {
      const read = yield* pullRequests
        .threadComments({ ...ref, threadId: thread.id, cursor })
        .pipe(Effect.option);
      if (Option.isNone(read)) break;
      comments.push(...read.value.comments);
      cursor = read.value.nextCursor ?? undefined;
    }
    return { comments, moreComments: cursor !== undefined };
  });

  /**
   * The PR's detail, read again when its cached head is one this checkout's own push left
   * behind. Agents pin merges and approvals to this headSha, so it must be current.
   */
  const freshDetail = Effect.fn("PullRequestsToolkit.freshDetail")(function* (
    ref: PullRequestRef,
    cwd: string,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const read = pullRequests.detail({ ...ref, allowStale: false });
    const detail = yield* read;
    if (
      detail.state !== "open" ||
      detail.headSha === undefined ||
      detail.observedAt === undefined ||
      detail.observedAt >= startedAt ||
      !(yield* git.remoteBranchLeftCommit({
        cwd,
        branch: detail.headBranch,
        commit: detail.headSha,
      }))
    ) {
      return detail;
    }
    yield* pullRequests.invalidate({ reference: ref });
    return yield* read;
  });

  const readSections = Effect.fn("PullRequestsToolkit.readSections")(function* (
    ref: PullRequestRef,
    cwd: string,
    sections: ReadonlyArray<PullRequestReadSection>,
    includeResolved: boolean,
    cursor: ReadCursor | undefined,
  ) {
    const wants = (section: PullRequestReadSection) => sections.includes(section);
    const diffCursor = cursor !== undefined && "diff" in cursor ? cursor.diff : undefined;
    // Detail first: when the checkout's own push left its cached head behind, the read that
    // refreshes it also clears the activity and diff read after it.
    const detail = yield* freshDetail(ref, cwd).pipe(Effect.mapError(forgeFailure));
    const [activity, diff] = yield* Effect.all(
      [
        pullRequests.activity(ref),
        wants("diff")
          ? pullRequests
              .diff({ ...ref, ...(diffCursor === undefined ? {} : { cursor: diffCursor }) })
              .pipe(Effect.asSome)
          : Effect.succeedNone,
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.mapError(forgeFailure));
    const wantsThreads = wants("threads");
    const wantsComments = wants("comments");
    const page =
      wantsThreads || wantsComments
        ? Option.some(
            conversationPage(
              activity,
              cursor !== undefined && "threads" in cursor
                ? cursor
                : { threads: wantsThreads ? 0 : null, comments: wantsComments ? 0 : null },
              includeResolved,
            ),
          )
        : Option.none();
    const threadRests = Option.isSome(page)
      ? yield* Effect.forEach(page.value.threads, (thread) => restOfThread(ref, thread), {
          concurrency: 4,
        })
      : [];
    const result: Omit<ReadPullRequestResult, "host" | "repository" | "number" | "url"> = {
      title: detail.title,
      state: detail.state,
      isDraft: detail.isDraft,
      author: detail.author?.login ?? null,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      headSha: detail.headSha ?? null,
      mergeability: detail.mergeability,
      behindBy: detail.behindBy ?? null,
      autoMergeEnabled: detail.autoMergeEnabled ?? null,
      checks: checksSummary(detail.checks),
      unresolvedThreads: activity.reviewThreads.filter((thread) => !thread.isResolved).length,
      ...(activity.reviewThreadsTruncated === true ? { unresolvedThreadsTruncated: true } : {}),
      ...(wants("body") ? { body: detail.body } : {}),
      ...(wants("checks") ? { checkRuns: detail.checks } : {}),
      ...(Option.isSome(page)
        ? {
            conversation: {
              ...(wantsThreads
                ? {
                    reviewThreads: page.value.threads.map((thread, index) => ({
                      id: thread.id,
                      path: thread.path,
                      line: thread.line,
                      isResolved: thread.isResolved,
                      isOutdated: thread.isOutdated,
                      comments: [...thread.comments, ...threadRests[index]!.comments].map(
                        (comment) => ({
                          author: comment.author?.login ?? null,
                          body: comment.body,
                          createdAt: comment.createdAt,
                        }),
                      ),
                      moreComments: threadRests[index]!.moreComments,
                    })),
                  }
                : {}),
              ...(wantsComments
                ? {
                    comments: page.value.comments.map((comment) => ({
                      id: comment.id,
                      kind: comment.kind,
                      author: comment.author?.login ?? null,
                      body: comment.body,
                      createdAt: comment.createdAt,
                      path: comment.path,
                      reviewState: comment.reviewState,
                    })),
                  }
                : {}),
              truncated:
                (wantsComments && activity.commentsTruncated) ||
                (wantsThreads && activity.reviewThreadsTruncated === true),
              nextCursor: page.value.next === null ? null : readCursors.encode(page.value.next),
            },
          }
        : {}),
      ...(Option.isSome(diff)
        ? {
            diff: {
              patch: diff.value.patch,
              truncated: diff.value.truncated,
              nextCursor:
                diff.value.nextCursor === null
                  ? null
                  : readCursors.encode({ diff: diff.value.nextCursor }),
            },
          }
        : {}),
    };
    return result;
  });

  const linkToThread = Effect.fn("PullRequestsToolkit.linkToThread")(function* (
    thread: OrchestrationV2ThreadShell,
    target: ResolvedTarget,
  ) {
    if (
      threadPullRequestsOf(thread).some(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      )
    ) {
      return;
    }
    yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId: yield* commandId("mcp-pr-create", thread.id),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        source: "created",
      })
      .pipe(Effect.catchCause(dispatchFailure(PullRequestLinkFailedError)));
  });

  return PullRequestsToolkit.of({
    link_pull_request: (input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestLinkFailedError);
        const project = yield* projectOf(thread, PullRequestLinkFailedError);
        const target = yield* resolveTarget(input, project);
        const existing = threadPullRequestsOf(thread).find((link) =>
          threadPullRequestKeysEqual(link, target),
        );
        if (existing && existing.source !== "stack-dismissed")
          return { ...target, alreadyLinked: true };
        const alreadyLinked = yield* engine
          .dispatch({
            type: "thread.pull-request.link",
            commandId: yield* commandId("mcp-pr-link", thread.id),
            threadId: thread.id,
            host: target.host,
            repository: target.repository,
            number: target.number,
            url: target.url,
            source: "agent",
          })
          .pipe(
            Effect.as(false),
            // The decider rejects a second link of the same PR; for the agent that is
            // the outcome it asked for, not an error.

            Effect.catchCause(dispatchFailure(PullRequestLinkFailedError)),
          );
        return { ...target, alreadyLinked };
      }),
    unlink_pull_request: (input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestUnlinkFailedError);
        const project = yield* projectOf(thread, PullRequestUnlinkFailedError);
        const target = yield* resolveTarget(input, project);
        if (!threadPullRequestsOf(thread).some((link) => threadPullRequestKeysEqual(link, target)))
          return {
            host: target.host,
            repository: target.repository,
            number: target.number,
            wasLinked: false,
          };
        const wasLinked = yield* engine
          .dispatch({
            type: "thread.pull-request.unlink",
            commandId: yield* commandId("mcp-pr-unlink", thread.id),
            threadId: thread.id,
            host: target.host,
            repository: target.repository,
            number: target.number,
          })
          .pipe(
            Effect.as(true),

            Effect.catchCause(dispatchFailure(PullRequestUnlinkFailedError)),
          );
        return {
          host: target.host,
          repository: target.repository,
          number: target.number,
          wasLinked,
        };
      }),
    list_thread_pull_requests: () =>
      requireThread(PullRequestListFailedError).pipe(Effect.map(listThreadPullRequests)),
    watch_pull_request: (input) => setWatching(input, true),
    unwatch_pull_request: (input) => setWatching(input, false),
    pull_request_read: (input) =>
      Effect.gen(function* () {
        const cursor =
          input.cursor === undefined ? undefined : yield* readCursors.decode(input.cursor);
        const { thread, project, target, ref } = yield* locate(input);
        // A cursor continues the one section it came from, with that read's options.
        const sections: ReadonlyArray<PullRequestReadSection> =
          cursor === undefined
            ? (input.include ?? [])
            : "diff" in cursor
              ? ["diff"]
              : [
                  ...(cursor.threads === null ? [] : (["threads"] as const)),
                  ...(cursor.comments === null ? [] : (["comments"] as const)),
                ];
        const includeResolved =
          cursor !== undefined && "includeResolved" in cursor
            ? cursor.includeResolved
            : input.includeResolved === true;
        return {
          ...identityOf(target),
          ...(yield* readSections(
            ref,
            thread.worktreePath ?? project.workspaceRoot,
            sections,
            includeResolved,
            cursor,
          )),
        };
      }),
    pull_request_list: (input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestForgeError);
        const listed = yield* pullRequests
          .list({
            projectId: thread.projectId,
            state: input.state ?? "open",
            involvement: input.involvement ?? "all",
            limit: input.limit ?? 30,
            ...(input.query === undefined ? {} : { query: input.query }),
            ...(input.cursor === undefined
              ? {}
              : { cursors: yield* listCursors.decode(input.cursor) }),
          })
          .pipe(Effect.mapError(forgeFailure));
        const failure = listed.errors[0];
        if (listed.entries.length === 0 && failure !== undefined) {
          return yield* new PullRequestForgeError({ detail: failure.message });
        }
        return {
          pullRequests: listed.entries.map((entry) => ({
            number: entry.number,
            title: entry.title,
            url: entry.url,
            author: entry.author?.login ?? null,
            headBranch: entry.headBranch,
            baseBranch: entry.baseBranch,
            state: entry.state,
            isDraft: entry.isDraft,
            reviewDecision: entry.reviewDecision ?? null,
            checksState: entry.checksState ?? null,
            updatedAt: entry.updatedAt,
          })),
          truncated: listed.truncated,
          nextCursor:
            Object.keys(listed.nextCursors).length === 0
              ? null
              : listCursors.encode(listed.nextCursors),
        };
      }),
    pull_request_create: (input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestForgeError);
        const project = yield* projectOf(thread, PullRequestForgeError);
        if (project === undefined) {
          return yield* new PullRequestForgeError({
            detail: "This thread's project was not found.",
          });
        }
        const created = yield* git
          .createPullRequest({
            cwd: thread.worktreePath ?? project.workspaceRoot,
            title: input.title,
            body: input.body,
            baseBranch: input.base,
            draft: input.draft,
          })
          .pipe(Effect.mapError(forgeFailure));
        if (created.url === undefined) {
          return yield* new PullRequestForgeError({
            detail:
              "The host accepted the PR but does not list it yet. Find it with pull_request_list.",
          });
        }
        const target = yield* resolveTarget({ url: created.url }, project);
        yield* linkToThread(thread, target);
        return {
          ...identityOf(target),
          created: created.status === "created",
          ...(thread.lineage.relationshipToParent === "subagent"
            ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
            : {}),
        };
      }),
    pull_request_update: (input) =>
      Effect.gen(function* () {
        if (
          input.title === undefined &&
          input.body === undefined &&
          input.ready === undefined &&
          input.state === undefined &&
          input.addLabels === undefined &&
          input.removeLabels === undefined &&
          input.requestReviewers === undefined
        ) {
          return yield* new PullRequestNothingToDoError({
            detail: "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers.",
          });
        }
        const { target, ref } = yield* locate(input);
        if (input.title !== undefined || input.body !== undefined) {
          yield* pullRequests
            .update({
              ...ref,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.body === undefined ? {} : { body: input.body }),
            })
            .pipe(Effect.mapError(forgeFailure));
        }
        for (const [labels, applied] of [
          [input.addLabels, true],
          [input.removeLabels, false],
        ] as const) {
          if (labels !== undefined) {
            yield* pullRequests
              .setLabels({ ...ref, labels, applied })
              .pipe(Effect.mapError(forgeFailure));
          }
        }
        if (input.requestReviewers !== undefined) {
          const reviewers = yield* Effect.forEach(input.requestReviewers, (name) =>
            reviewerNamed(ref, name),
          );
          yield* pullRequests
            .requestReviewers({ ...ref, reviewers, requested: true })
            .pipe(Effect.mapError(forgeFailure));
        }
        if (input.ready !== undefined) {
          yield* pullRequests
            .runAction({ ...ref, action: input.ready ? "ready" : "draft" })
            .pipe(Effect.mapError(forgeFailure));
        }
        if (input.state !== undefined) {
          yield* pullRequests
            .runAction({ ...ref, action: input.state === "closed" ? "close" : "reopen" })
            .pipe(Effect.mapError(forgeFailure));
        }
        return identityOf(target);
      }),
    pull_request_respond: (input) =>
      Effect.gen(function* () {
        if (
          input.body === undefined &&
          (input.reviewThreadId === undefined || input.resolved === undefined)
        ) {
          return yield* new PullRequestNothingToDoError({
            detail: "Pass body, or reviewThreadId with resolved.",
          });
        }
        if (input.reviewThreadId === undefined && input.resolved !== undefined) {
          return yield* new PullRequestNothingToDoError({
            detail: "resolved needs reviewThreadId.",
          });
        }
        const { target, ref } = yield* locate(input);
        const reviewThreadId = input.reviewThreadId;
        if (input.body !== undefined) {
          yield* (
            reviewThreadId === undefined
              ? pullRequests.comment({ ...ref, body: input.body })
              : pullRequests.replyToThread({ ...ref, threadId: reviewThreadId, body: input.body })
          ).pipe(Effect.mapError(forgeFailure));
        }
        if (reviewThreadId !== undefined && input.resolved !== undefined) {
          yield* pullRequests
            .setThreadResolution({ ...ref, threadId: reviewThreadId, resolved: input.resolved })
            .pipe(
              Effect.mapError((error) =>
                input.body === undefined
                  ? forgeFailure(error)
                  : new PullRequestForgeError({
                      // A retry with the body would post the reply twice.
                      detail: `The reply was posted, but setting resolved failed: ${error.message} Retry without body.`,
                      cause: error,
                    }),
              ),
            );
        }
        return {
          ...identityOf(target),
          replied: input.body !== undefined,
          resolved: input.resolved ?? null,
        };
      }),
    pull_request_review: (input) =>
      Effect.gen(function* () {
        if (input.verdict === "approve" && input.expectedHeadSha === undefined) {
          return yield* new PullRequestForgeError({
            detail:
              "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.",
          });
        }
        const { target, ref } = yield* locate(input);
        const comments = yield* reviewComments(ref, input.comments ?? []);
        yield* pullRequests
          .submitReview({
            ...ref,
            verdict: input.verdict,
            body: input.body ?? "",
            comments,
            ...(input.expectedHeadSha === undefined
              ? {}
              : { expectedHeadSha: input.expectedHeadSha }),
          })
          .pipe(Effect.mapError(forgeFailure));
        return identityOf(target);
      }),
    pull_request_merge: (input) =>
      Effect.gen(function* () {
        const { target, ref } = yield* locate(input);
        yield* pullRequests
          .runAction({
            ...ref,
            action: input.auto === true ? "enable-auto-merge" : "merge",
            expectedHeadSha: input.expectedHeadSha,
            ...(input.method === undefined ? {} : { mergeMethod: input.method }),
          })
          .pipe(Effect.mapError(forgeFailure));
        // The host has acted by now, so a failed read is not a failed merge: an error here
        // would invite a second merge.
        return yield* pullRequests.summary({ ...ref, allowStale: false }).pipe(
          Effect.match({
            onSuccess: (after) => ({ ...identityOf(target), state: after.state }),
            onFailure: (error) => ({
              ...identityOf(target),
              state: null,
              note: `${input.auto === true ? "Auto-merge is on" : "The host accepted the merge"}, but reading the PR afterwards failed: ${error.message} Do not ${input.auto === true ? "enable it" : "merge"} again. pull_request_read shows its state.`,
            }),
          }),
        );
      }),
    ci_logs: (input) =>
      Effect.gen(function* () {
        const { target, ref } = yield* locate(input);
        const checks = yield* pullRequests
          .checkLogs({
            ...ref,
            tailLines: input.tailLines ?? 200,
            ...(input.check === undefined ? {} : { check: input.check }),
          })
          .pipe(Effect.mapError(forgeFailure));
        return { ...identityOf(target), checks };
      }),
    ci_rerun: (input) =>
      Effect.gen(function* () {
        const { thread, target, ref } = yield* locate(input);
        const checks = yield* pullRequests
          .rerunChecks({ ...ref, ...(input.check === undefined ? {} : { check: input.check }) })
          .pipe(Effect.mapError(forgeFailure));
        // Like a push, a rerun makes a watch's finished checks stale, so the thread keeps working
        // until a read sees them run. The rerun already happened, so a failed reopen only logs.
        if (
          checks.some((check) => check.rerun) &&
          threadPullRequestsOf(thread).some((link) => link.watch?.checksPending !== undefined)
        ) {
          yield* engine
            .dispatch({
              type: "thread.pull-request-watch.checks-reopen",
              commandId: yield* commandId("mcp-ci-rerun-checks", thread.id),
              threadId: thread.id,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("reopening a watch's checks after a rerun failed", cause),
              ),
            );
        }
        return { ...identityOf(target), checks };
      }),
  });
});

export const PullRequestsToolkitHandlersLive = PullRequestsToolkit.toLayer(make);
