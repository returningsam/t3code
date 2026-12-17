import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

/** A worktree whose index or reflogs changed this recently is still being worked in. */
export const WORKTREE_ACTIVE_WINDOW_MS = 60 * 60 * 1000;

export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
}

/** Runs `git <args>` in `cwd` and reports its exit code instead of failing on a non-zero one. */
export type RunGit<E = never> = (
  cwd: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<CommandResult, E>;

/** The screenshot runner's detached checkout (`shots-runner`, `wt-shots-runner`) is never cleaned up. */
export const isScreenshotRunnerWorktree = (worktreePath: string): boolean =>
  worktreePath.replace(/[\\/]+$/, "").endsWith("shots-runner");

const lines = (stdout: string) => stdout.split("\n").filter((line) => line.length > 0);

/**
 * True when the worktree's index or HEAD log, or `branch`'s reflog in the main checkout, changed
 * within the last hour, or when Git can't say where those files are. A missing file doesn't count.
 */
export const worktreeRecentlyActive = Effect.fn("mergedWorktrees.worktreeRecentlyActive")(
  function* (input: {
    readonly git: RunGit;
    readonly mainCheckout: string;
    readonly worktreePath: string;
    readonly branch: string;
    readonly nowMs: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const own = yield* input.git(input.worktreePath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
      "--git-path",
      "logs/HEAD",
    ]);
    const reflog = yield* input.git(input.mainCheckout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      `logs/refs/heads/${input.branch}`,
    ]);
    if (own.code !== 0 || reflog.code !== 0) return true;
    const files = [...lines(own.stdout), ...lines(reflog.stdout)];
    for (const file of files) {
      const modified = yield* fileSystem.stat(file).pipe(
        Effect.map((info) => Option.getOrNull(info.mtime)),
        Effect.orElseSucceed(() => null),
      );
      if (modified !== null && input.nowMs - modified.getTime() < WORKTREE_ACTIVE_WINDOW_MS) {
        return true;
      }
    }
    return false;
  },
);

/** Arguments for `lsof` that list every process's cwd as `c<command>` and `n<path>` lines. */
export const LSOF_CWD_ARGS = ["-a", "-d", "cwd", "-Fcn"] as const;

/**
 * The commands whose cwd is `realDir` or inside it, from `lsof -a -d cwd -Fcn` output. Null when
 * lsof failed, printed nothing, or `realDir` has characters lsof escapes, so callers fail closed.
 */
export function processesInside(
  lsof: CommandResult | null,
  realDir: string,
): ReadonlyArray<string> | null {
  if (lsof === null || lsof.code !== 0 || lsof.stdout.trim().length === 0) return null;
  if (/[^\x20-\x7e]|\\/.test(realDir)) return null;
  const users = new Set<string>();
  let command = "";
  for (const line of lsof.stdout.split("\n")) {
    if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n")) {
      const cwd = line.slice(1);
      if (cwd === realDir || cwd.startsWith(`${realDir}/`)) users.add(command);
    }
  }
  return [...users].toSorted();
}

/**
 * Whether anyone committed on `branch`: its reflog has a commit entry, or it has no reflog left.
 * A worktree nobody committed in also sits on the default branch's history.
 */
export const branchHasOwnCommits = (git: RunGit, mainCheckout: string, branch: string) =>
  git(mainCheckout, ["reflog", "show", "--format=%gs", `refs/heads/${branch}`, "--"]).pipe(
    Effect.map((result) => {
      const entries = result.code === 0 ? lines(result.stdout) : [];
      return entries.length === 0 || entries.some((entry) => entry.startsWith("commit"));
    }),
  );

export interface MergedPullRequestHead {
  readonly number: number;
  readonly headSha: string;
  readonly isCrossRepository: boolean;
}

export type SquashMergeMatch =
  | { readonly _tag: "merged"; readonly pullRequest: MergedPullRequestHead }
  | { readonly _tag: "unavailable"; readonly pullRequest: MergedPullRequestHead }
  | { readonly _tag: "none" };

/**
 * The first merged pull request from this repository whose head contains `branchRef`, whatever
 * its base. A head commit missing locally is fetched from `refs/pull/<n>/head` first. Reports
 * `unavailable` when a pull request's head still can't be found and none matched.
 */
export const findSquashMergedPullRequest = Effect.fn("mergedWorktrees.findSquashMergedPullRequest")(
  function* (input: {
    readonly git: RunGit;
    readonly mainCheckout: string;
    readonly branchRef: string;
    readonly pullRequests: ReadonlyArray<MergedPullRequestHead>;
    readonly remote?: string;
  }) {
    const hasCommit = (sha: string) =>
      input
        .git(input.mainCheckout, ["cat-file", "-e", `${sha}^{commit}`])
        .pipe(Effect.map((result) => result.code === 0));
    const candidates = input.pullRequests.filter((pullRequest) => !pullRequest.isCrossRepository);
    const missing: Array<MergedPullRequestHead> = [];
    for (const pullRequest of candidates) {
      if (!(yield* hasCommit(pullRequest.headSha))) missing.push(pullRequest);
    }
    if (missing.length > 0) {
      yield* input.git(input.mainCheckout, [
        "fetch",
        "-q",
        "--no-write-fetch-head",
        "--",
        input.remote ?? "origin",
        ...missing.map((pullRequest) => `refs/pull/${pullRequest.number}/head`),
      ]);
    }
    let unavailable: MergedPullRequestHead | null = null;
    for (const pullRequest of candidates) {
      if (missing.includes(pullRequest) && !(yield* hasCommit(pullRequest.headSha))) {
        unavailable ??= pullRequest;
        continue;
      }
      const contained = yield* input.git(input.mainCheckout, [
        "merge-base",
        "--is-ancestor",
        input.branchRef,
        pullRequest.headSha,
      ]);
      if (contained.code === 0) return { _tag: "merged", pullRequest } satisfies SquashMergeMatch;
    }
    if (unavailable === null) return { _tag: "none" } satisfies SquashMergeMatch;
    return { _tag: "unavailable", pullRequest: unavailable } satisfies SquashMergeMatch;
  },
);
