import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isAbsolutePath, isExplicitRelativePath } from "@t3tools/shared/path";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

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
import { removeLinkedWorktree } from "../vcs/worktreeRemoval.ts";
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

/** Exit code 3 matches `wt new` when a repository is not in the container layout yet. */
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

const linkMainTrackingBranch = Effect.fn("cli.worktree.linkMainTrackingBranch")(function* (
  git: GitRunner,
  mainCheckout: string,
  worktreeBranch: string,
  trackingBranch: string,
) {
  const branchRef = `refs/heads/${worktreeBranch}`;
  const trackingRef = `refs/heads/${trackingBranch}`;
  if (!(yield* git.refExists(mainCheckout, trackingRef))) {
    yield* git.requireSuccess(mainCheckout, [
      "branch",
      "--quiet",
      "--track",
      "--",
      trackingBranch,
      branchRef,
    ]);
    return;
  }
  const remote = yield* git.readConfig(mainCheckout, `branch.${trackingBranch}.remote`);
  const merge = yield* git.readConfig(mainCheckout, `branch.${trackingBranch}.merge`);
  const tracksBranch = remote === "." && merge === branchRef;
  const defaultBranchRef = yield* git.defaultBranch(mainCheckout);
  const defaultBranchShort = defaultBranchRef.replace(/^origin\//, "");
  // Reopening a pushed branch (whose rm restored origin/<branch>) re-links it to <prefix>/<branch>,
  // while leaving the default branch and unrelated upstreams untouched.
  const tracksOwnOrigin =
    trackingBranch !== defaultBranchShort && remote === "origin" && merge === trackingRef;
  if (!tracksBranch && !tracksOwnOrigin && (remote !== null || merge !== null)) return;

  const trackingCommit = yield* git.stdout(mainCheckout, [
    "rev-parse",
    "--verify",
    `${trackingRef}^{commit}`,
  ]);
  const branchCommit = yield* git.stdout(mainCheckout, [
    "rev-parse",
    "--verify",
    `${branchRef}^{commit}`,
  ]);
  if (trackingCommit === null || branchCommit === null) return;
  if (!(yield* git.isAncestor(mainCheckout, trackingCommit, branchCommit))) return;

  if (!tracksBranch) {
    yield* git.requireSuccess(mainCheckout, [
      "branch",
      "--quiet",
      `--set-upstream-to=${branchRef}`,
      "--",
      trackingBranch,
    ]);
  }
  if (trackingCommit === branchCommit) return;

  const worktrees = yield* git.listWorktrees(mainCheckout);
  if (worktrees.some((entry) => !entry.prunable && entry.branch === trackingBranch)) return;
  yield* git.requireSuccess(mainCheckout, [
    "update-ref",
    "-m",
    `fast-forward to ${worktreeBranch}`,
    trackingRef,
    branchCommit,
    trackingCommit,
  ]);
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
  yield* requireWorktreeWorkflowEnabledOffline(Option.fromUndefinedOr(options.baseDir));
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* makeGitRunner;
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);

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
    state.container !== null &&
    state.file !== null &&
    legacyWtFileMigration(state.file, state.legacy) !== null
  ) {
    yield* updateContainerFile(fileSystem, path, state.container, (file) =>
      legacyWtFileMigration(file, state.legacy),
    ).pipe(Effect.ignore);
  }

  const { layout } = state;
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

  yield* linkMainTrackingBranch(git, layout.mainCheckout, worktreeBranch, branch).pipe(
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
  return worktreeDir;
});

export type WorktreeRmTrackingBranchResult =
  | { readonly branch: string; readonly outcome: "removed" }
  | { readonly branch: string; readonly outcome: "kept"; readonly reason: string };

export interface WorktreeRmOptions {
  readonly target: string;
  readonly force?: boolean | undefined;
  readonly merged?: boolean | undefined;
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

  if (!force) {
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

export const worktreeCommand = Command.make("worktree").pipe(
  Command.withDescription("Create and remove Git worktrees in the container layout."),
  Command.withSubcommands([worktreeNewCommand, worktreeRmCommand]),
);
