import { GitCommandError } from "@t3tools/contracts/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isAbsolutePath, isExplicitRelativePath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ProcessRunner from "../processRunner.ts";
import {
  branchPrefixPaths,
  CONTAINER_MAIN_FOLDER,
  CONTAINER_WORKTREES_FOLDER,
  type GitWorktreeListEntry,
  isProtectedDefaultBranchName,
  legacyWtFileMigration,
  parseWorktreeListPorcelain,
  readContainerLayoutState,
  updateContainerFile,
  worktreeBranchPrefixes,
} from "../vcs/containerLayout.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import {
  branchHasOwnCommits,
  findSquashMergedPullRequest,
  isScreenshotRunnerWorktree,
  LSOF_CWD_ARGS,
  type MergedPullRequestHead,
  processesInside,
  type RunGit,
  worktreeRecentlyActive,
} from "../vcs/mergedWorktrees.ts";
import { linkedAdminDir, REMOVAL_MARK, removeLinkedWorktree } from "../vcs/worktreeRemoval.ts";
import { baseDirFlag } from "./config.ts";
import {
  requireWorktreeWorkflowEnabledOffline,
  WorktreeWorkflowOffError,
} from "./worktreeWorkflowGate.ts";

export class WorktreeCliError extends Schema.TaggedError<WorktreeCliError>()("WorktreeCliError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

/** Exits with code 3 when a repository is not in the container layout yet. */
export class WorktreeLayoutRequiredError extends Schema.TaggedError<WorktreeLayoutRequiredError>()(
  "WorktreeLayoutRequiredError",
  { detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 3;
  override get message(): string {
    return this.detail;
  }
}

const WorktreeKnownError = Schema.Union([
  WorktreeWorkflowOffError,
  WorktreeCliError,
  WorktreeLayoutRequiredError,
]);
const isWorktreeKnownError = Schema.is(WorktreeKnownError);

const reportWorktreeErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isWorktreeKnownError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const REMOVAL_IN_PROGRESS_REASON = "another removal is running or was interrupted";

const removalInProgressDetail = (worktreeDir: string) =>
  `Another removal of ${worktreeDir} is running or was interrupted (use --force if nothing is removing it).`;

const hasRemovalMark = Effect.fnUntraced(function* (worktreeDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const adminDir = Option.getOrNull(yield* linkedAdminDir(worktreeDir));
  return (
    adminDir !== null &&
    (yield* fileSystem
      .exists(path.join(adminDir, REMOVAL_MARK))
      .pipe(Effect.orElseSucceed(() => true)))
  );
});

const makeGitRunner = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const baseEnv = unsetInheritedRepositoryEnv(process.env, platform);

  const run = Effect.fn("cli.worktree.git")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: { readonly env?: NodeJS.ProcessEnv | undefined; readonly timeoutMs?: number },
  ) {
    return yield* processRunner
      .run({
        command: "git",
        args,
        cwd,
        env: options?.env === undefined ? baseEnv : { ...baseEnv, ...options.env },
        timeout: Duration.millis(options?.timeoutMs ?? 60_000),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorktreeCliError({
              detail: `git ${args[0] ?? ""} failed to run.`,
              cause,
            }),
        ),
      );
  });

  const stdout = Effect.fn("cli.worktree.gitStdout")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* run(cwd, args);
    return result.code === 0 ? result.stdout.trim() : null;
  });

  const succeeds = Effect.fn("cli.worktree.gitSucceeds")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    return (yield* run(cwd, args)).code === 0;
  });

  const requireSuccess = Effect.fn("cli.worktree.gitRequireSuccess")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options?: { readonly forwardOutputToStderr?: boolean },
  ) {
    const result = yield* run(cwd, args);
    if (options?.forwardOutputToStderr) {
      if (result.stdout.length > 0) yield* Console.error(result.stdout.trimEnd());
      if (result.stderr.length > 0) yield* Console.error(result.stderr.trimEnd());
    }
    if (result.code !== 0) {
      const detail =
        result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed.`;
      return yield* new WorktreeCliError({ detail });
    }
    return result;
  });

  const listWorktrees = Effect.fn("cli.worktree.listWorktrees")(function* (cwd: string) {
    const nul = yield* run(cwd, ["worktree", "list", "--porcelain", "-z"]);
    if (nul.code === 0) return parseWorktreeListPorcelain(nul.stdout);
    const plain = yield* requireSuccess(cwd, ["worktree", "list", "--porcelain"]);
    return parseWorktreeListPorcelain(plain.stdout.replaceAll("\n", "\0"));
  });

  const readConfig = (cwd: string, key: string) => stdout(cwd, ["config", "--get", key]);

  const refExists = (cwd: string, ref: string) =>
    succeeds(cwd, ["show-ref", "--verify", "--quiet", ref]);

  const commitExists = (cwd: string, ref: string) =>
    succeeds(cwd, ["rev-parse", "--quiet", "--verify", `${ref}^{commit}`]);

  const isAncestor = (cwd: string, ancestor: string, descendant: string) =>
    succeeds(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);

  const defaultBranch = Effect.fn("cli.worktree.defaultBranch")(function* (cwd: string) {
    const originHead = yield* stdout(cwd, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    if (originHead !== null && originHead.length > 0) return originHead;
    if (yield* refExists(cwd, "refs/heads/main")) return "main";
    if (yield* refExists(cwd, "refs/heads/master")) return "master";
    return "main";
  });

  return {
    run,
    stdout,
    succeeds,
    requireSuccess,
    listWorktrees,
    readConfig,
    refExists,
    commitExists,
    isAncestor,
    defaultBranch,
  };
});

type GitRunner = Effect.Success<typeof makeGitRunner>;

const resolveGitCommonDirAt = Effect.fn("cli.worktree.resolveGitCommonDirAt")(function* (
  git: GitRunner,
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const common = yield* git.stdout(directory, ["rev-parse", "--git-common-dir"]);
  if (common === null || common.length === 0) return null;
  const physical = yield* fileSystem
    .realPath(directory)
    .pipe(Effect.orElseSucceed(() => directory));
  return path.resolve(physical, common);
});

const discoverCommonDir = Effect.fn("cli.worktree.discoverCommonDir")(function* (
  git: GitRunner,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const direct = yield* resolveGitCommonDirAt(git, cwd);
  if (direct !== null) {
    const isBare = yield* git.stdout(cwd, ["rev-parse", "--is-bare-repository"]);
    if (isBare === "true" || path.basename(direct) !== ".git") {
      return yield* new WorktreeCliError({ detail: "Bare repositories are not supported." });
    }
    return direct;
  }

  const mainCandidate = path.join(cwd, CONTAINER_MAIN_FOLDER);
  const mainExists = yield* fileSystem.stat(mainCandidate).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  if (mainExists) {
    const mainCommon = yield* resolveGitCommonDirAt(git, mainCandidate);
    if (mainCommon !== null) {
      const physicalMain = yield* fileSystem
        .realPath(mainCandidate)
        .pipe(Effect.orElseSucceed(() => mainCandidate));
      const isBare = yield* git.stdout(mainCandidate, ["rev-parse", "--is-bare-repository"]);
      if (isBare === "true" || path.basename(mainCommon) !== ".git") {
        return yield* new WorktreeCliError({ detail: "Bare repositories are not supported." });
      }
      if (path.dirname(mainCommon) === physicalMain) {
        return mainCommon;
      }
    }
  }

  return yield* new WorktreeCliError({ detail: "Not in a Git repository." });
});

const commits = (count: number) => (count === 1 ? "1 commit" : `${count} commits`);

export interface TrackResult {
  /** One line saying what changed. */
  readonly line: string;
  /** `<branch>` diverged from `<prefix>/<branch>` or couldn't be moved. */
  readonly failed: boolean;
}

/**
 * Points `<branch>` in the main checkout at `<prefix>/<branch>`, whatever it tracked before, and
 * fast-forwards it: directly when no worktree has it checked out, or with `git merge --ff-only`
 * in the worktree that has it when that tree has no uncommitted changes. It never moves
 * `<branch>` off its own commits.
 */
const trackMainBranch = Effect.fn("cli.worktree.trackMainBranch")(function* (
  git: GitRunner,
  mainCheckout: string,
  worktreeBranch: string,
  branch: string,
) {
  const wtRef = `refs/heads/${worktreeBranch}`;
  const branchRef = `refs/heads/${branch}`;
  if (!(yield* git.refExists(mainCheckout, branchRef))) {
    yield* git.requireSuccess(mainCheckout, ["branch", "-q", "--track", "--", branch, wtRef]);
    return {
      line: `created ${branch} tracking ${worktreeBranch}`,
      failed: false,
    } satisfies TrackResult;
  }

  const count = Effect.fnUntraced(function* (from: string, to: string) {
    const counted = yield* git.stdout(mainCheckout, [
      "rev-list",
      "--count",
      `${from}..${to}`,
      "--",
    ]);
    return Number(counted ?? "0");
  });
  const changes: Array<string> = [];
  let note = "";
  let failed = false;
  const holder = (yield* git.listWorktrees(mainCheckout)).find(
    (entry) => !entry.prunable && entry.branch === branch,
  )?.path;

  if (yield* git.isAncestor(mainCheckout, wtRef, branchRef)) {
    const ahead = yield* count(wtRef, branchRef);
    if (ahead > 0) note = `${commits(ahead)} ahead of ${worktreeBranch}, left as is`;
  } else {
    const behind = yield* count(branchRef, wtRef);
    if (!(yield* git.isAncestor(mainCheckout, branchRef, wtRef))) {
      const own = yield* count(wtRef, branchRef);
      note = `diverged from ${worktreeBranch} (${commits(own)} of its own, ${behind} behind), left as is`;
      failed = true;
    } else if (holder === undefined) {
      if (yield* git.succeeds(mainCheckout, ["branch", "-q", "-f", "--", branch, wtRef])) {
        changes.push(`fast-forwarded ${commits(behind)}`);
      } else {
        note = `${commits(behind)} behind ${worktreeBranch}, and git refused to move it (a rebase or bisect may be using it)`;
        failed = true;
      }
    } else {
      const status = yield* git.stdout(holder, ["status", "--porcelain", "--untracked-files=no"]);
      if (status === null || status.length > 0) {
        note = `${commits(behind)} behind ${worktreeBranch}, left as is because ${holder} has it checked out with uncommitted changes`;
      } else if (yield* git.succeeds(holder, ["merge", "-q", "--ff-only", wtRef])) {
        changes.push(`fast-forwarded ${commits(behind)} in ${holder}`);
      } else {
        note = `${commits(behind)} behind ${worktreeBranch}, and git merge --ff-only failed in ${holder}`;
        failed = true;
      }
    }
  }

  const remote = yield* git.readConfig(mainCheckout, `branch.${branch}.remote`);
  const merge = yield* git.readConfig(mainCheckout, `branch.${branch}.merge`);
  if (remote !== "." || merge !== wtRef) {
    const mergeShort = merge?.replace(/^refs\/heads\//, "") ?? "";
    const was = remote === null ? "none" : remote === "." ? mergeShort : `${remote}/${mergeShort}`;
    yield* git.requireSuccess(mainCheckout, [
      "branch",
      "-q",
      `--set-upstream-to=${worktreeBranch}`,
      "--",
      branch,
    ]);
    changes.unshift(`set upstream to ${worktreeBranch} (was ${was})`);
  }

  let line = `${branch}: ${changes.length > 0 ? changes.join(", ") : `already tracks ${worktreeBranch}`}`;
  if (note.length > 0) line += `; ${note}`;
  return { line, failed } satisfies TrackResult;
});

const requireContainerLayout = Effect.fn("cli.worktree.requireContainerLayout")(function* (
  git: GitRunner,
  cwd: string,
  options?: { readonly readOnly?: boolean },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commonDir = yield* discoverCommonDir(git, cwd);
  const state = yield* readContainerLayoutState(fileSystem, path, commonDir);
  if (state === null) {
    return yield* new WorktreeCliError({ detail: "Bare repositories are not supported." });
  }
  if (state.layout === null) {
    if (state.container !== null) {
      return yield* new WorktreeLayoutRequiredError({
        detail: `${state.container} has a main/ checkout, but the container layout is off. Turn on Container layout in Settings > Labs > Worktree workflow (Repository layout) or set "containerLayout": true in ${path.join(state.container, "t3.json")}.`,
      });
    }
    return yield* new WorktreeLayoutRequiredError({
      detail: `${state.mainCheckout} is not in the container layout (main/ + worktrees/) yet. Open the project in Settings > Labs > Worktree workflow and use Convert to container layout under Repository layout.`,
    });
  }
  if (
    options?.readOnly !== true &&
    state.container !== null &&
    state.file !== null &&
    legacyWtFileMigration(state.file, state.legacy) !== null
  ) {
    yield* updateContainerFile(fileSystem, path, state.container, (file) =>
      legacyWtFileMigration(file, state.legacy),
    ).pipe(Effect.ignore);
  }
  return state.layout;
});

const REGISTRY_FILE = "worktree-repos";

const decodeMergedPullRequests = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        headRefOid: Schema.String,
        isCrossRepository: Schema.Boolean,
      }),
    ),
  ),
);

/** Adds `container` to the registry `t3 worktree gc --all` reads. Failures are ignored. */
const registerContainer = Effect.fn("cli.worktree.registerContainer")(function* (
  baseDir: string,
  container: string,
) {
  yield* Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const registry = path.join(baseDir, REGISTRY_FILE);
    const existing = yield* fileSystem
      .readFileString(registry)
      .pipe(Effect.orElseSucceed(() => ""));
    if (existing.split("\n").includes(container)) return;
    yield* fileSystem.makeDirectory(baseDir, { recursive: true });
    yield* fileSystem.writeFileString(registry, `${container}\n`, { flag: "a" });
  }).pipe(Effect.ignore);
});

export interface WorktreeTrackOptions {
  readonly branch?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
}

export const runWorktreeTrack = Effect.fn("cli.worktree.track")(function* (
  options: WorktreeTrackOptions,
) {
  yield* requireWorktreeWorkflowEnabledOffline(Option.fromUndefinedOr(options.baseDir));
  const git = yield* makeGitRunner;
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);
  const layout = yield* requireContainerLayout(git, cwd);
  const prefixSlash = `${layout.branchPrefix}/`;
  let branch: string;
  if (options.branch !== undefined) {
    branch = options.branch.startsWith(prefixSlash)
      ? options.branch.slice(prefixSlash.length)
      : options.branch;
  } else {
    const current = yield* git.stdout(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]);
    if (current === null || current.length === 0) {
      return yield* new WorktreeCliError({
        detail: "Usage: t3 worktree track [<branch>] (HEAD is detached).",
      });
    }
    if (!current.startsWith(prefixSlash)) {
      return yield* new WorktreeCliError({
        detail: `Usage: t3 worktree track [<branch>] (${current} isn't a ${prefixSlash} branch).`,
      });
    }
    branch = current.slice(prefixSlash.length);
  }
  const worktreeBranch = `${prefixSlash}${branch}`;
  if (
    branch.length === 0 ||
    branch.startsWith("-") ||
    !(yield* git.succeeds(layout.mainCheckout, ["check-ref-format", "--branch", worktreeBranch]))
  ) {
    return yield* new WorktreeCliError({ detail: `Invalid branch name: ${branch}` });
  }
  if (!(yield* git.refExists(layout.mainCheckout, `refs/heads/${worktreeBranch}`))) {
    return yield* new WorktreeCliError({ detail: `No local branch ${worktreeBranch}.` });
  }
  const defaultBranch = (yield* git.defaultBranch(layout.mainCheckout)).replace(/^origin\//, "");
  if (isProtectedDefaultBranchName(branch, defaultBranch)) {
    return yield* new WorktreeCliError({
      detail: `${branch} is the default branch, so it keeps its own upstream.`,
    });
  }
  return yield* trackMainBranch(git, layout.mainCheckout, worktreeBranch, branch);
});

export interface WorktreeNewOptions {
  readonly branch: string;
  readonly base?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
}

export const runWorktreeNew = Effect.fn("cli.worktree.new")(function* (
  options: WorktreeNewOptions,
) {
  const gate = yield* requireWorktreeWorkflowEnabledOffline(
    Option.fromUndefinedOr(options.baseDir),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* makeGitRunner;
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);

  const layout = yield* requireContainerLayout(git, cwd);
  const prefixSlash = `${layout.branchPrefix}/`;
  const branch = options.branch.startsWith(prefixSlash)
    ? options.branch.slice(prefixSlash.length)
    : options.branch;
  if (branch.trim().length === 0 || branch.startsWith("-")) {
    return yield* new WorktreeCliError({ detail: `Invalid branch name: ${options.branch}` });
  }

  const worktreeBranch = `${layout.branchPrefix}/${branch}`;
  const validWorktreeBranch = yield* git.succeeds(layout.mainCheckout, [
    "check-ref-format",
    "--branch",
    worktreeBranch,
  ]);
  const validTrackingBranch = yield* git.succeeds(layout.mainCheckout, [
    "check-ref-format",
    "--branch",
    branch,
  ]);
  if (!validWorktreeBranch || !validTrackingBranch) {
    return yield* new WorktreeCliError({ detail: `Invalid branch name: ${options.branch}` });
  }

  const prefixPaths = branchPrefixPaths(layout.branchPrefix);
  if (prefixPaths.includes(branch)) {
    return yield* new WorktreeCliError({
      detail: `Branch "${branch}" conflicts with the container branch prefix "${layout.branchPrefix}".`,
    });
  }
  for (const blocking of prefixPaths) {
    if (yield* git.refExists(layout.mainCheckout, `refs/heads/${blocking}`)) {
      return yield* new WorktreeCliError({
        detail: `Branch "${blocking}" already exists and blocks creating "${worktreeBranch}".`,
      });
    }
  }
  for (const ancestor of branchPrefixPaths(branch).slice(0, -1)) {
    if (yield* git.refExists(layout.mainCheckout, `refs/heads/${ancestor}`)) {
      return yield* new WorktreeCliError({
        detail: `Branch "${ancestor}" already exists and blocks tracking branch "${branch}".`,
      });
    }
  }
  const nestedTrackingRefs = yield* git.stdout(layout.mainCheckout, [
    "for-each-ref",
    "--count=1",
    "--format=%(refname:short)",
    `refs/heads/${branch}/*`,
  ]);
  if (nestedTrackingRefs !== null && nestedTrackingRefs.length > 0) {
    return yield* new WorktreeCliError({
      detail: `Branch "${nestedTrackingRefs}" already exists and blocks tracking branch "${branch}".`,
    });
  }

  const worktreesRoot = path.join(layout.container, CONTAINER_WORKTREES_FOLDER);
  yield* fileSystem
    .makeDirectory(worktreesRoot, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) => new WorktreeCliError({ detail: `Could not create ${worktreesRoot}.`, cause }),
      ),
    );

  const worktreeDir = path.join(worktreesRoot, worktreeBranch.replaceAll("/", "-"));
  if (yield* fileSystem.exists(worktreeDir).pipe(Effect.orElseSucceed(() => false))) {
    return yield* new WorktreeCliError({ detail: `${worktreeDir} already exists.` });
  }

  let createdBranch = false;
  if (yield* git.refExists(layout.mainCheckout, `refs/heads/${worktreeBranch}`)) {
    yield* git.requireSuccess(
      layout.mainCheckout,
      ["worktree", "add", worktreeDir, worktreeBranch],
      { forwardOutputToStderr: true },
    );
  } else {
    let base = options.base;
    if (base !== undefined) {
      if (base.trim().length === 0 || base.startsWith("-")) {
        return yield* new WorktreeCliError({ detail: `Invalid base ref: ${base}` });
      }
    } else {
      const fetched = yield* git.run(layout.mainCheckout, ["fetch", "-q", "origin"]);
      if (fetched.stderr.trim().length > 0) {
        yield* Console.error(fetched.stderr.trimEnd());
      }
      if (yield* git.refExists(layout.mainCheckout, `refs/heads/${branch}`)) {
        base = branch;
      } else if (yield* git.refExists(layout.mainCheckout, `refs/remotes/origin/${branch}`)) {
        base = `origin/${branch}`;
      } else {
        base = yield* git.defaultBranch(layout.mainCheckout);
      }
    }
    yield* git.requireSuccess(
      layout.mainCheckout,
      ["worktree", "add", "--no-track", "-b", worktreeBranch, worktreeDir, base],
      { forwardOutputToStderr: true },
    );
    createdBranch = true;
  }

  const defaultBranch = (yield* git.defaultBranch(layout.mainCheckout)).replace(/^origin\//, "");
  const linkTrackingBranch = isProtectedDefaultBranchName(branch, defaultBranch)
    ? Effect.void
    : trackMainBranch(git, layout.mainCheckout, worktreeBranch, branch).pipe(
        Effect.flatMap((result) =>
          result.failed ? Console.error(`t3 worktree new: ${result.line}`) : Effect.void,
        ),
      );
  yield* linkTrackingBranch.pipe(
    Effect.tapError(() =>
      Effect.gen(function* () {
        yield* git
          .run(layout.mainCheckout, ["worktree", "remove", "--force", "--", worktreeDir])
          .pipe(Effect.ignore);
        if (createdBranch) {
          yield* git
            .run(layout.mainCheckout, ["branch", "-q", "-D", "--", worktreeBranch])
            .pipe(Effect.ignore);
        }
      }),
    ),
  );
  yield* registerContainer(gate.baseDir, layout.container);
  return worktreeDir;
});

export type WorktreeRmTrackingBranchResult =
  | { readonly branch: string; readonly outcome: "removed" }
  | { readonly branch: string; readonly outcome: "kept"; readonly reason: string };

export interface WorktreeRmOptions {
  readonly target: string;
  readonly force?: boolean | undefined;
  readonly merged?: boolean | undefined;
  /** Refuses when the worktree branch no longer points here, so gc never drops a new commit. */
  readonly expectedCommit?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
}

export const runWorktreeRm = Effect.fn("cli.worktree.rm")(function* (options: WorktreeRmOptions) {
  yield* requireWorktreeWorkflowEnabledOffline(Option.fromUndefinedOr(options.baseDir));
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* makeGitRunner;
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);
  const force = options.force === true;
  const merged = options.merged === true;

  if (options.target.trim().length === 0) {
    return yield* new WorktreeCliError({
      detail: "Specify a branch name or worktree path to remove.",
    });
  }

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));

  const isExplicitPath = isAbsolutePath(options.target) || isExplicitRelativePath(options.target);
  const candidateDir = path.resolve(cwd, options.target);
  const targetIsDir = yield* fileSystem.stat(candidateDir).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );

  let mainCheckout: string | undefined;
  let worktreeDir: string | undefined;
  let worktreeBranch: string | undefined;
  let prefixes: ReadonlyArray<string> | undefined;

  if (targetIsDir) {
    const dir = yield* realPath(candidateDir);
    const commonDir = yield* resolveGitCommonDirAt(git, dir);
    const toplevel = yield* git.stdout(dir, ["rev-parse", "--show-toplevel"]);
    if (commonDir !== null && path.basename(commonDir) === ".git" && toplevel !== null) {
      const realToplevel = yield* realPath(toplevel);
      const checkoutMain = path.dirname(commonDir);
      const realMain = yield* realPath(checkoutMain);
      // A bare name like `docs` can match a folder inside `main/`; treat only explicit paths or
      // linked worktrees as directory targets so `t3 worktree rm docs` still removes branch `docs`.
      if (realToplevel !== realMain || isExplicitPath) {
        if (realToplevel === realMain) {
          return yield* new WorktreeCliError({
            detail: `Cannot remove the main checkout: ${realToplevel}`,
          });
        }
        const state = yield* readContainerLayoutState(fileSystem, path, commonDir);
        const head = yield* git.stdout(realToplevel, [
          "symbolic-ref",
          "--quiet",
          "--short",
          "HEAD",
        ]);
        if (head === null || head.length === 0) {
          return yield* new WorktreeCliError({
            detail: `Worktree HEAD is detached: ${realToplevel}`,
          });
        }
        mainCheckout = checkoutMain;
        prefixes = worktreeBranchPrefixes(state?.layout ?? null);
        worktreeDir = realToplevel;
        worktreeBranch = head;
      }
    } else if (isExplicitPath) {
      return yield* new WorktreeCliError({ detail: `Not a Git worktree: ${options.target}` });
    }
  }

  if (
    mainCheckout === undefined ||
    worktreeDir === undefined ||
    worktreeBranch === undefined ||
    prefixes === undefined
  ) {
    const commonDir = yield* discoverCommonDir(git, cwd);
    mainCheckout = path.dirname(commonDir);
    const state = yield* readContainerLayoutState(fileSystem, path, commonDir);
    prefixes = worktreeBranchPrefixes(state?.layout ?? null);
    const worktrees = yield* git.listWorktrees(mainCheckout);
    const candidates = prefixes.some((prefix) => options.target.startsWith(`${prefix}/`))
      ? [options.target]
      : prefixes.map((prefix) => `${prefix}/${options.target}`);
    let matched: GitWorktreeListEntry | undefined;
    for (const candidate of candidates) {
      matched = worktrees.find((entry) => !entry.prunable && entry.branch === candidate);
      if (matched !== undefined) break;
    }
    if (matched === undefined || matched.branch === null) {
      return yield* new WorktreeCliError({
        detail: `No worktree has ${candidates[0]} checked out.`,
      });
    }
    worktreeDir = yield* realPath(matched.path);
    worktreeBranch = matched.branch;
    if ((yield* realPath(mainCheckout)) === worktreeDir) {
      return yield* new WorktreeCliError({
        detail: `Cannot remove the main checkout: ${worktreeDir}`,
      });
    }
  }

  const matchedPrefix = prefixes.find((prefix) => worktreeBranch.startsWith(`${prefix}/`));
  if (matchedPrefix === undefined) {
    return yield* new WorktreeCliError({
      detail: `${worktreeDir} is on ${worktreeBranch}, not a ${prefixes.map((prefix) => `${prefix}/`).join(" or ")} branch.`,
    });
  }
  const branch = worktreeBranch.slice(matchedPrefix.length + 1);
  const defaultBranch = yield* git.defaultBranch(mainCheckout);

  if (options.expectedCommit !== undefined) {
    const current = yield* git.stdout(mainCheckout, [
      "rev-parse",
      "--verify",
      `refs/heads/${worktreeBranch}^{commit}`,
    ]);
    if (current !== options.expectedCommit) {
      return yield* new WorktreeCliError({
        detail: `${worktreeBranch} moved since it was checked, so it was kept.`,
      });
    }
  }
  if (!force) {
    if (yield* hasRemovalMark(worktreeDir)) {
      return yield* new WorktreeCliError({ detail: removalInProgressDetail(worktreeDir) });
    }
    const status = yield* git.requireSuccess(worktreeDir, [
      "status",
      "--porcelain",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    if (status.stdout.length > 0) {
      return yield* new WorktreeCliError({
        detail: `Uncommitted changes in ${worktreeDir} (use --force).`,
      });
    }
    if (!merged) {
      const refs = [branch, `origin/${branch}`, defaultBranch];
      let reachable = false;
      for (const ref of refs) {
        if (
          (yield* git.commitExists(mainCheckout, ref)) &&
          (yield* git.isAncestor(mainCheckout, `refs/heads/${worktreeBranch}`, ref))
        ) {
          reachable = true;
          break;
        }
      }
      if (!reachable) {
        return yield* new WorktreeCliError({
          detail: `${worktreeBranch} has commits not on ${branch}, origin/${branch}, or ${defaultBranch} (use --force or --merged).`,
        });
      }
    }
  }

  const executeForRemoval = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly timeoutMs?: number | null | undefined;
    readonly allowNonZeroExit?: boolean | undefined;
  }) =>
    git
      .run(input.cwd, input.args, {
        env: input.env,
        ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
      })
      .pipe(
        Effect.flatMap((result) =>
          result.code === 0 || input.allowNonZeroExit
            ? Effect.succeed({
                code: result.code,
                exitCode: result.code,
                stdout: result.stdout,
                stderr: result.stderr,
                stdoutTruncated: false,
                stderrTruncated: false,
              })
            : Effect.fail(
                new GitCommandError({
                  operation: input.operation,
                  command: `git ${input.args.join(" ")}`,
                  cwd: input.cwd,
                  detail: result.stderr.trim() || result.stdout.trim() || "git failed",
                }),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "GitCommandError"
            ? error
            : new GitCommandError({
                operation: input.operation,
                command: `git ${input.args.join(" ")}`,
                cwd: input.cwd,
                detail: error.message,
                cause: error,
              }),
        ),
      );

  yield* removeLinkedWorktree({
    operation: "cli.worktree.rm",
    cwd: mainCheckout,
    worktreePath: worktreeDir,
    force,
    execute: executeForRemoval as Parameters<typeof removeLinkedWorktree>[0]["execute"],
    run: (args, runCwd) => git.requireSuccess(runCwd, args),
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "WorktreeCliError"
        ? error
        : new WorktreeCliError({ detail: error.message, cause: error }),
    ),
  );

  const wtCommit = yield* git.stdout(mainCheckout, [
    "rev-parse",
    "--verify",
    `refs/heads/${worktreeBranch}^{commit}`,
  ]);

  yield* git.requireSuccess(mainCheckout, ["branch", "-q", "-D", "--", worktreeBranch]);

  const defaultBranchShort = defaultBranch.replace(/^origin\//, "");
  const restoreOrUnsetUpstream = Effect.fnUntraced(function* () {
    if (yield* git.commitExists(mainCheckout, `refs/remotes/origin/${branch}`)) {
      yield* git.requireSuccess(mainCheckout, [
        "branch",
        "-q",
        `--set-upstream-to=origin/${branch}`,
        "--",
        branch,
      ]);
      return true;
    }
    yield* git.run(mainCheckout, ["branch", "-q", "--unset-upstream", "--", branch]);
    return false;
  });

  let trackingBranch: WorktreeRmTrackingBranchResult | null = null;
  if (yield* git.refExists(mainCheckout, `refs/heads/${branch}`)) {
    const remote = yield* git.readConfig(mainCheckout, `branch.${branch}.remote`);
    const merge = yield* git.readConfig(mainCheckout, `branch.${branch}.merge`);
    if (remote === "." && merge === `refs/heads/${worktreeBranch}`) {
      const remainingWorktrees = yield* git.listWorktrees(mainCheckout);
      const checkedOut = remainingWorktrees.find(
        (entry) => !entry.prunable && entry.branch === branch,
      );
      if (checkedOut !== undefined) {
        yield* restoreOrUnsetUpstream();
        trackingBranch = {
          branch,
          outcome: "kept",
          reason: `checked out in ${checkedOut.path}`,
        };
      } else if (isProtectedDefaultBranchName(branch, defaultBranchShort)) {
        yield* restoreOrUnsetUpstream();
        trackingBranch = {
          branch,
          outcome: "kept",
          reason: "default branch",
        };
      } else if (merged) {
        const branchRef = `refs/heads/${branch}`;
        const ancestorOfWt =
          wtCommit !== null && (yield* git.isAncestor(mainCheckout, branchRef, wtCommit));
        const ancestorOfDefault =
          (yield* git.commitExists(mainCheckout, defaultBranch)) &&
          (yield* git.isAncestor(mainCheckout, branchRef, defaultBranch));
        if (ancestorOfWt || ancestorOfDefault) {
          yield* git.requireSuccess(mainCheckout, ["branch", "-q", "-D", "--", branch]);
          trackingBranch = { branch, outcome: "removed" };
        } else {
          yield* restoreOrUnsetUpstream();
          const branchSha = yield* git.stdout(mainCheckout, [
            "rev-parse",
            "--verify",
            `${branchRef}^{commit}`,
          ]);
          const pushed =
            branchSha !== null &&
            ((yield* git.stdout(mainCheckout, [
              "for-each-ref",
              "--count=1",
              "--format=%(refname)",
              "--contains",
              branchSha,
              "refs/remotes",
            ])) ?? "") !== "";
          trackingBranch = {
            branch,
            outcome: "kept",
            reason: pushed ? `has commits not on ${worktreeBranch}` : "has unpushed commits",
          };
        }
      } else if (yield* git.commitExists(mainCheckout, `refs/remotes/origin/${branch}`)) {
        yield* git.requireSuccess(mainCheckout, [
          "branch",
          "-q",
          `--set-upstream-to=origin/${branch}`,
          "--",
          branch,
        ]);
        trackingBranch = {
          branch,
          outcome: "kept",
          reason: `tracks origin/${branch}`,
        };
      } else {
        yield* git.run(mainCheckout, ["branch", "-q", "--unset-upstream", "--", branch]);
        if (
          (yield* git.commitExists(mainCheckout, defaultBranch)) &&
          (yield* git.isAncestor(mainCheckout, `refs/heads/${branch}`, defaultBranch))
        ) {
          yield* git.requireSuccess(mainCheckout, ["branch", "-q", "-D", "--", branch]);
          trackingBranch = { branch, outcome: "removed" };
        } else {
          trackingBranch = {
            branch,
            outcome: "kept",
            reason: "has unpushed commits",
          };
        }
      }
    }
  }

  return { worktreeDir, worktreeBranch, trackingBranch };
});

const GC_ENV = {
  GH_PROMPT_DISABLED: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  // In a partial clone, looking up a missing commit would fetch from the promisor remote.
  GIT_NO_LAZY_FETCH: "1",
};

/** `host/owner/repo` for gh's -R, from an origin URL such as `git@github.com:owner/repo.git`. */
const ghRepositoryFromRemoteUrl = (url: string): string | null => {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]+)[:/](.+\/[^/]+)$/.exec(url.trim());
  return match === null ? null : `${match[1]}/${match[2]!.replace(/\.git$/, "")}`;
};

/**
 * The folders T3 Code's live threads work in, and the worktrees it made for threads, read from its
 * database opened read-only, so the answer is the same whether or not the server runs. Empty
 * without a database, and null when there is one that can't be read.
 */
const readT3Worktrees = Effect.fn("cli.worktree.readT3Worktrees")(function* (dbPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fileSystem.exists(dbPath).pipe(Effect.orElseSucceed(() => true))))
    return { threads: [], recorded: [] };
  const read = yield* Effect.exit(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threads = yield* sql<{ readonly folder: string }>`
        SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS "folder"
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      `;
      const recorded = yield* sql<{ readonly folder: string }>`
        SELECT real_root AS "folder" FROM task_folders
      `;
      return { threads, recorded };
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true }))),
  );
  if (Exit.isFailure(read)) return null;
  const realPaths = (rows: ReadonlyArray<{ readonly folder: string }>) =>
    Effect.forEach(rows, (row) => {
      const resolved = path.resolve(row.folder);
      return fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
    });
  return {
    threads: yield* realPaths(read.value.threads),
    recorded: yield* realPaths(read.value.recorded),
  };
});

export interface WorktreeGcOptions {
  readonly dryRun?: boolean | undefined;
  readonly all?: boolean | undefined;
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
  /** Overrides the clock for the one-hour activity check. */
  readonly nowMs?: number | undefined;
}

/**
 * Removes merged worktrees that are clean, unlocked, idle for an hour, with no process inside,
 * not made by T3 Code for a thread and no T3 Code thread working in them, committed on, and
 * contained in the default branch or a merged same-repo pull request. After a squash merge, main/'s `<branch>` goes too when the pull request
 * contains it and nothing has it.
 */
export const runWorktreeGc = Effect.fn("cli.worktree.gc")(function* (options: WorktreeGcOptions) {
  const gate = yield* requireWorktreeWorkflowEnabledOffline(
    Option.fromUndefinedOr(options.baseDir),
  );
  const t3Worktrees = yield* readT3Worktrees(gate.paths.dbPath);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const git = yield* makeGitRunner;
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);
  const dryRun = options.dryRun === true;
  const nowMs = options.nowMs ?? (yield* Clock.currentTimeMillis);
  const registry = path.join(gate.baseDir, REGISTRY_FILE);
  const output: Array<string> = [];
  const print = (line: string) =>
    Effect.sync(() => output.push(line)).pipe(Effect.andThen(Console.log(line)));
  let failed = false;

  const gitRun: RunGit = (runCwd, args) =>
    git
      .run(runCwd, args, { env: GC_ENV })
      .pipe(Effect.orElseSucceed(() => ({ code: null, stdout: "" })));
  const runTool = (command: string, args: ReadonlyArray<string>, runCwd: string) =>
    processRunner
      .run({
        command,
        args,
        cwd: runCwd,
        env: { ...unsetInheritedRepositoryEnv(process.env, platform), ...GC_ENV },
        timeout: Duration.seconds(60),
      })
      .pipe(Effect.orElseSucceed(() => null));

  const containerOf = Effect.fnUntraced(function* (dir: string) {
    const layout = yield* requireContainerLayout(git, dir, { readOnly: dryRun }).pipe(
      Effect.orElseSucceed(() => null),
    );
    return layout;
  });

  const gcRepo = Effect.fnUntraced(function* (container: string) {
    const name = path.basename(container);
    const say = (line: string) => print(`${name}: ${line}`);
    const layout = yield* containerOf(container);
    if (layout === null) return yield* say(`skipped: no container layout at ${container}`);
    const root = layout.mainCheckout;
    const prefixSlash = `${layout.branchPrefix}/`;

    if (
      (yield* gitRun(root, ["fetch", "-q", "--prune", "--no-write-fetch-head", "origin"])).code !==
      0
    ) {
      yield* say("git fetch failed, checking against local refs");
    }
    const defaultBranch = yield* git.defaultBranch(root);
    const originUrl = yield* git.stdout(root, ["remote", "get-url", "origin"]);
    const ghRepository = originUrl === null ? null : ghRepositoryFromRemoteUrl(originUrl);
    let ghOk = true;
    const mergedPullRequests = Effect.fnUntraced(function* (branch: string) {
      if (!ghOk) return null;
      const result = yield* runTool(
        "gh",
        [
          "pr",
          "list",
          `--head=${branch}`,
          "--state",
          "merged",
          "--limit",
          "100",
          "--json",
          "number,headRefOid,isCrossRepository",
          ...(ghRepository === null ? [] : ["-R", ghRepository]),
        ],
        root,
      );
      const parsed =
        result !== null && result.code === 0
          ? yield* decodeMergedPullRequests(result.stdout).pipe(Effect.orElseSucceed(() => null))
          : null;
      if (parsed === null) {
        ghOk = false;
        const why = result === null ? "gh not found" : result.stderr.split("\n")[0]?.trim();
        yield* say(`gh failed (${why || "no output"}): skipping squash-merge checks`);
        return null;
      }
      return parsed.map((pr) => ({
        number: pr.number,
        headSha: pr.headRefOid,
        isCrossRepository: pr.isCrossRepository,
      }));
    });

    for (const entry of yield* git.listWorktrees(root)) {
      if (
        entry.branch === null ||
        !entry.branch.startsWith(prefixSlash) ||
        entry.prunable ||
        isScreenshotRunnerWorktree(entry.path) ||
        (yield* fileSystem.realPath(entry.path).pipe(Effect.orElseSucceed(() => entry.path))) ===
          (yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root)))
      ) {
        continue;
      }
      const dir = entry.path;
      const folder = path.basename(dir);
      const worktreeBranch = entry.branch;
      const branch = worktreeBranch.slice(prefixSlash.length);
      if (entry.locked) {
        yield* say(`skipped ${folder} (${worktreeBranch}): locked`);
        continue;
      }
      if (yield* hasRemovalMark(dir)) {
        yield* say(`skipped ${folder} (${worktreeBranch}): ${REMOVAL_IN_PROGRESS_REASON}`);
        continue;
      }

      const checkedCommit = yield* git.stdout(root, [
        "rev-parse",
        "--verify",
        `refs/heads/${worktreeBranch}^{commit}`,
      ]);
      if (checkedCommit === null) continue;
      const used = yield* branchHasOwnCommits(gitRun, root, worktreeBranch);
      const inDefault = yield* git.isAncestor(root, checkedCommit, defaultBranch);
      let why = used && inDefault ? `merged into ${defaultBranch}` : "";

      const status = yield* gitRun(dir, [
        "status",
        "--porcelain",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ]);
      if (status.code !== 0) {
        if (why) yield* say(`skipped ${folder} (${worktreeBranch}): ${why}, but git status failed`);
        continue;
      }
      if (status.stdout.trim().length > 0) {
        if (why) {
          yield* say(`skipped ${folder} (${worktreeBranch}): ${why}, but has uncommitted changes`);
        }
        continue;
      }
      // Status misses assume-unchanged and skip-worktree files, whose edits removal would lose.
      const hidden = yield* gitRun(dir, ["ls-files", "-v"]);
      if (hidden.code !== 0 || hidden.stdout.split("\n").some((line) => /^[a-zS] /.test(line))) {
        if (why) {
          yield* say(
            `skipped ${folder} (${worktreeBranch}): ${why}, but has files hidden from git status`,
          );
        }
        continue;
      }

      let mergedPullRequest: MergedPullRequestHead | null = null;
      if (!why && used && !inDefault) {
        const pullRequests = yield* mergedPullRequests(branch);
        if (pullRequests === null) continue;
        const match = yield* findSquashMergedPullRequest({
          git: gitRun,
          mainCheckout: root,
          branchRef: checkedCommit,
          pullRequests,
        });
        if (match._tag === "merged") {
          mergedPullRequest = match.pullRequest;
          why = `PR #${match.pullRequest.number} merged`;
        } else if (match._tag === "unavailable") {
          yield* say(
            `skipped ${folder} (${worktreeBranch}): PR #${match.pullRequest.number}'s head ${match.pullRequest.headSha.slice(0, 7)} isn't available locally`,
          );
        }
      }
      if (!why) continue;

      const realDir = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      if (t3Worktrees === null) {
        yield* say(
          `skipped ${folder} (${worktreeBranch}): ${why}, but T3 Code's threads in ${gate.paths.dbPath} couldn't be read to rule out one using it`,
        );
        continue;
      }
      if (
        t3Worktrees.threads.some(
          (used) => used === realDir || used.startsWith(`${realDir}${path.sep}`),
        )
      ) {
        yield* say(
          `skipped ${folder} (${worktreeBranch}): ${why}, but a T3 Code thread works in it`,
        );
        continue;
      }
      // Removing it here would leave T3 Code's record of it, which a later worktree there inherits.
      if (t3Worktrees.recorded.includes(realDir)) {
        yield* say(
          `skipped ${folder} (${worktreeBranch}): ${why}, but T3 Code made it for a thread and still has it on record`,
        );
        continue;
      }
      if (
        yield* worktreeRecentlyActive({
          git: gitRun,
          mainCheckout: root,
          worktreePath: dir,
          branch: worktreeBranch,
          nowMs,
        })
      ) {
        yield* say(`skipped ${folder} (${worktreeBranch}): ${why}, but active in the last hour`);
        continue;
      }
      const lsof = yield* runTool("lsof", LSOF_CWD_ARGS, root);
      const users = processesInside(
        lsof === null ? null : { code: lsof.code, stdout: lsof.stdout },
        realDir,
      );
      if (users === null) {
        yield* say(
          `skipped ${folder} (${worktreeBranch}): ${why}, but lsof failed, so it can't tell whether anything runs there`,
        );
        continue;
      }
      if (users.length > 0) {
        yield* say(
          `skipped ${folder} (${worktreeBranch}): ${why}, but in use by ${users.join(", ")}`,
        );
        continue;
      }

      if (dryRun) {
        yield* say(`would remove ${folder} (${worktreeBranch}, ${why})`);
      } else {
        const removed = yield* runWorktreeRm({
          target: realDir,
          merged: mergedPullRequest !== null,
          expectedCommit: checkedCommit,
          baseDir: options.baseDir,
          cwd: root,
        }).pipe(Effect.result);
        if (removed._tag === "Failure") {
          if (
            removed.failure._tag === "WorktreeCliError" &&
            removed.failure.detail === removalInProgressDetail(realDir)
          ) {
            yield* say(`skipped ${folder} (${worktreeBranch}): ${REMOVAL_IN_PROGRESS_REASON}`);
          } else {
            yield* say(`failed to remove ${folder}: ${removed.failure.message}`);
            failed = true;
          }
          continue;
        }
        yield* say(`removed ${folder} (${worktreeBranch}, ${why})`);
      }

      // rm keeps <branch> after a squash merge, since the default branch doesn't contain it.
      if (mergedPullRequest === null) continue;
      const branchCommit = yield* git.stdout(root, [
        "rev-parse",
        "--verify",
        "-q",
        `refs/heads/${branch}^{commit}`,
      ]);
      if (branchCommit === null) continue;
      const holder = (yield* git.listWorktrees(root)).find(
        (other) => !other.prunable && other.branch === branch,
      );
      if (holder !== undefined) {
        yield* say(`kept branch ${branch}: checked out in ${holder.path}`);
      } else if (
        !isProtectedDefaultBranchName(branch, defaultBranch.replace(/^origin\//, "")) &&
        (yield* git.isAncestor(root, branchCommit, mergedPullRequest.headSha))
      ) {
        if (dryRun) {
          yield* say(`would delete branch ${branch} (in PR #${mergedPullRequest.number})`);
        } else if (
          yield* git.succeeds(root, ["update-ref", "-d", `refs/heads/${branch}`, branchCommit])
        ) {
          yield* git.succeeds(root, ["config", "--remove-section", `branch.${branch}`]);
          yield* say(`deleted branch ${branch} (in PR #${mergedPullRequest.number})`);
        } else {
          failed = true;
        }
      }
    }
  });

  if (options.all === true) {
    const listed = yield* fileSystem
      .readFileString(registry)
      .pipe(Effect.orElseSucceed(() => null));
    if (listed === null) {
      yield* print(`t3 worktree gc: no repos registered yet in ${registry}`);
      return { output, failed };
    }
    const repos = [...new Set(listed.split("\n").filter((line) => line.length > 0))];
    const live: Array<string> = [];
    for (const container of repos) {
      if ((yield* containerOf(container)) !== null) {
        live.push(container);
      } else {
        yield* print(
          `t3 worktree gc: ${dryRun ? "would drop" : "dropped"} ${container} from the registry: no container layout`,
        );
      }
    }
    if (!dryRun && live.length !== repos.length) {
      yield* fileSystem
        .writeFileString(registry, live.map((container) => `${container}\n`).join(""))
        .pipe(Effect.ignore);
    }
    for (const container of live) yield* gcRepo(container);
  } else {
    const layout = yield* requireContainerLayout(git, cwd, { readOnly: dryRun });
    if (!dryRun) yield* registerContainer(gate.baseDir, layout.container);
    yield* gcRepo(layout.container);
  }
  return { output, failed };
});

const worktreeNewCommand = Command.make("new", {
  baseDir: baseDirFlag,
  base: Flag.String("base").pipe(
    Flag.withDescription("Base ref to branch from instead of resolving automatically."),
    Flag.optional,
  ),
  branch: Argument.String("branch").pipe(
    Argument.withDescription("Branch name for the new worktree (without or with prefix)."),
  ),
}).pipe(
  Command.withDescription("Create a worktree in the container layout and print its path."),
  Command.withHandler((flags) =>
    reportWorktreeErrors(
      runWorktreeNew({
        branch: flags.branch,
        base: Option.getOrUndefined(flags.base),
        baseDir: Option.getOrUndefined(flags.baseDir),
      }).pipe(
        Effect.flatMap((worktreeDir) => Console.log(worktreeDir)),
        Effect.provide(ProcessRunner.layer),
      ),
    ),
  ),
);

const worktreeRmCommand = Command.make("rm", {
  baseDir: baseDirFlag,
  force: Flag.Boolean("force").pipe(
    Flag.withAlias("f"),
    Flag.withDescription("Remove even with uncommitted changes or unmerged commits."),
    Flag.withDefault(false),
  ),
  merged: Flag.Boolean("merged").pipe(
    Flag.withDescription("Skip the unmerged-commits check (for squash-merged branches)."),
    Flag.withDefault(false),
  ),
  target: Argument.String("target").pipe(
    Argument.withDescription("Branch name or worktree directory path to remove."),
  ),
}).pipe(
  Command.withDescription("Remove a container-layout worktree and its worktree branch."),
  Command.withHandler((flags) =>
    reportWorktreeErrors(
      runWorktreeRm({
        target: flags.target,
        force: flags.force,
        merged: flags.merged,
        baseDir: Option.getOrUndefined(flags.baseDir),
      }).pipe(
        Effect.flatMap(({ worktreeDir, worktreeBranch, trackingBranch }) =>
          Console.error(`t3 worktree rm: removed ${worktreeDir} and ${worktreeBranch}`).pipe(
            Effect.andThen(
              trackingBranch === null
                ? Effect.void
                : trackingBranch.outcome === "removed"
                  ? Console.error(`t3 worktree rm: removed branch ${trackingBranch.branch}`)
                  : Console.error(
                      `t3 worktree rm: kept branch ${trackingBranch.branch} (${trackingBranch.reason})`,
                    ),
            ),
          ),
        ),
        Effect.provide(ProcessRunner.layer),
      ),
    ),
  ),
);

const worktreeTrackCommand = Command.make("track", {
  baseDir: baseDirFlag,
  branch: Argument.String("branch").pipe(
    Argument.withDescription(
      "Branch in main/ to track <prefix>/<branch> (default: the current branch).",
    ),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Make <branch> in main/ track <prefix>/<branch> and fast-forward it. Exits 1 when it has diverged.",
  ),
  Command.withHandler((flags) =>
    reportWorktreeErrors(
      runWorktreeTrack({
        branch: Option.getOrUndefined(flags.branch),
        baseDir: Option.getOrUndefined(flags.baseDir),
      }).pipe(
        Effect.flatMap((result) =>
          result.failed
            ? Effect.fail(new WorktreeCliError({ detail: `t3 worktree track: ${result.line}` }))
            : Console.log(`t3 worktree track: ${result.line}`),
        ),
        Effect.provide(ProcessRunner.layer),
      ),
    ),
  ),
);

const worktreeGcCommand = Command.make("gc", {
  baseDir: baseDirFlag,
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withAlias("n"),
    Flag.withDescription("Print what would be removed without removing anything."),
    Flag.withDefault(false),
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withAlias("a"),
    Flag.withDescription("Clean up every repository t3 worktree new or gc has seen."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Remove merged worktrees that are clean, idle for an hour, and not in use by any process or tied to a T3 Code thread.",
  ),
  Command.withHandler((flags) =>
    reportWorktreeErrors(
      runWorktreeGc({
        dryRun: flags.dryRun,
        all: flags.all,
        baseDir: Option.getOrUndefined(flags.baseDir),
      }).pipe(
        Effect.flatMap(({ failed }) =>
          failed
            ? Effect.fail(new WorktreeCliError({ detail: "t3 worktree gc: a removal failed." }))
            : Effect.void,
        ),
        Effect.provide(ProcessRunner.layer),
      ),
    ),
  ),
);

export const worktreeCommand = Command.make("worktree").pipe(
  Command.withDescription(
    "Create, track, clean up and remove Git worktrees in the container layout.",
  ),
  Command.withSubcommands([
    worktreeNewCommand,
    worktreeRmCommand,
    worktreeTrackCommand,
    worktreeGcCommand,
  ]),
);
