import {
  CommandId,
  ContainerLayoutError,
  type ContainerLayoutUnavailableReason,
  type OrchestrationV2ThreadShell,
  type ProjectContainerLayout,
  type ProjectConvertToContainerLayoutResult,
  type ProjectId,
  type ProjectUpdateContainerLayoutInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { ContainerLayoutEnabled } from "../vcs/ContainerLayoutEnabled.ts";
import {
  branchPrefixPaths,
  CONTAINER_MAIN_FOLDER,
  CONTAINER_WORKTREES_FOLDER,
  type ContainerFileStatus,
  type ContainerLayoutState,
  DEFAULT_CONTAINER_BRANCH_PREFIX,
  isInsideGitWorkTree,
  isProjectBoard,
  legacyWtFileMigration,
  mergeContainerFile,
  normalizeContainerBranchPrefix,
  readContainerLayoutState,
  updateContainerFile,
} from "../vcs/containerLayout.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "./ProjectService.ts";

/**
 * A project's container layout settings, which live in `<container>/t3.json` beside its main
 * checkout so the CLI and other checkouts read the same values.
 */
export class ContainerLayoutSettings extends Context.Service<
  ContainerLayoutSettings,
  {
    readonly read: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectContainerLayout, ContainerLayoutError>;
    /** Saves nothing, without failing, when the project's container file can't be saved. */
    readonly update: (
      input: ProjectUpdateContainerLayoutInput,
    ) => Effect.Effect<ProjectContainerLayout, ContainerLayoutError>;
    /** Moves a regular main checkout into `<root>/main` with sibling `worktrees/` and `t3.json`. */
    readonly convert: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectConvertToContainerLayoutResult, ContainerLayoutError>;
  }
>()("t3/project/ContainerLayoutSettings") {}

const FILE_UNAVAILABLE_REASONS = {
  missing: null,
  json: null,
  lenient: "commented-file",
  invalid: "invalid-file",
  unreadable: "unreadable-file",
  symlink: "symlink-file",
} as const satisfies Record<ContainerFileStatus, ContainerLayoutUnavailableReason | null>;

const ACTIVE_THREAD_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

const isActiveProjectThread = (thread: OrchestrationV2ThreadShell): boolean =>
  thread.deletedAt === null &&
  (thread.activeRunId !== null ||
    ACTIVE_THREAD_STATUSES.has(thread.status) ||
    (thread.activityRunStatus != null && ACTIVE_THREAD_STATUSES.has(thread.activityRunStatus)) ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (thread.runningSubagentCount ?? 0) > 0);

const unavailableReason = (
  state: ContainerLayoutState | null,
): ContainerLayoutUnavailableReason | null => {
  if (state === null) return "not-git";
  if (state.container === null) return "no-main-folder";
  if (state.insideWorkTree || state.file === null) return "inside-work-tree";
  return FILE_UNAVAILABLE_REASONS[state.file.status];
};

const settingsOf = (
  state: ContainerLayoutState | null,
  convertible = false,
): ProjectContainerLayout => ({
  unavailable: unavailableReason(state),
  convertible,
  containerLayout: state?.layout != null,
  branchPrefix: state?.settings.branchPrefix ?? DEFAULT_CONTAINER_BRANCH_PREFIX,
  projectBoard: state?.settings.projectBoard ?? null,
  legacyWtFile: state?.legacy != null,
});

const DISABLED_SETTINGS: ProjectContainerLayout = {
  ...settingsOf(null, false),
  unavailable: "worktree-workflow-off",
};

interface WorktreeEntry {
  readonly path: string;
  readonly prunable: boolean;
  readonly bare: boolean;
}

const parseWorktreeEntries = (stdout: string): ReadonlyArray<WorktreeEntry> => {
  const entries: Array<WorktreeEntry> = [];
  for (const record of stdout.split("\0\0")) {
    if (record.length === 0) continue;
    let worktreePath: string | null = null;
    let prunable = false;
    let bare = false;
    for (const field of record.split("\0")) {
      if (field.startsWith("worktree ")) {
        worktreePath = field.slice("worktree ".length);
      } else if (field === "prunable" || field.startsWith("prunable ")) {
        prunable = true;
      } else if (field === "bare") {
        bare = true;
      }
    }
    if (worktreePath !== null) {
      entries.push({ path: worktreePath, prunable, bare });
    }
  }
  return entries;
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectService = yield* ProjectService.ProjectService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const containerLayoutEnabled = yield* ContainerLayoutEnabled;

  const gitStdout = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation, cwd, args, allowNonZeroExit: true, timeoutMs: 5_000 }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
      Effect.orElseSucceed(() => null),
    );

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));

  const isCheckoutRoot = Effect.fn("ContainerLayoutSettings.isCheckoutRoot")(function* (
    folder: string,
  ) {
    if (!(yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => false)))) return null;
    const root = yield* gitStdout("ContainerLayoutSettings.checkoutRoot", folder, [
      "rev-parse",
      "--show-toplevel",
    ]);
    if (root === null) return null;
    return (yield* realPath(root)) === (yield* realPath(folder));
  });

  const getProjectRow = Effect.fn("ContainerLayoutSettings.getProjectRow")(function* (
    operation: ContainerLayoutError["operation"],
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .get(projectId)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerLayoutError({ operation, detail: "Could not read the project.", cause }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new ContainerLayoutError({
        operation,
        detail: `Project ${projectId} was not found.`,
      });
    }
    return project.value;
  });

  /**
   * Whether `workspaceRoot` is a standalone main Git checkout eligible for conversion to
   * `<root>/main` + `<root>/worktrees`. Returns an error reason string or null when eligible.
   */
  const conversionBlocker = Effect.fn("ContainerLayoutSettings.conversionBlocker")(function* (
    workspaceRoot: string,
  ): Effect.fn.Return<string | null> {
    const root = path.resolve(workspaceRoot);
    if (path.dirname(root) === root) {
      return "Cannot convert a filesystem root directory.";
    }
    if (path.basename(root) === CONTAINER_MAIN_FOLDER) {
      return "This project is already in a folder named main.";
    }
    if (Option.isSome(yield* fileSystem.readLink(root).pipe(Effect.option))) {
      return "Cannot convert a symbolic link folder.";
    }
    const rootInfo = yield* fileSystem.stat(root).pipe(Effect.option);
    if (Option.isNone(rootInfo) || rootInfo.value.type !== "Directory") {
      return "The project directory does not exist.";
    }
    const dotGit = path.join(root, ".git");
    if (Option.isSome(yield* fileSystem.readLink(dotGit).pipe(Effect.option))) {
      return "Cannot convert a repository whose .git entry is a symbolic link.";
    }
    const dotGitInfo = yield* fileSystem.stat(dotGit).pipe(Effect.option);
    if (Option.isNone(dotGitInfo) || dotGitInfo.value.type !== "Directory") {
      return "Only a repository's main checkout (with a .git directory) can be converted.";
    }
    const isBare = yield* gitStdout("ContainerLayoutSettings.convert.isBare", root, [
      "rev-parse",
      "--is-bare-repository",
    ]);
    if (isBare !== "false") {
      return "Bare repositories cannot be converted.";
    }
    const toplevel = yield* gitStdout("ContainerLayoutSettings.convert.toplevel", root, [
      "rev-parse",
      "--show-toplevel",
    ]);
    const physicalRoot = yield* realPath(root);
    if (toplevel === null || (yield* realPath(toplevel)) !== physicalRoot) {
      return "Only the repository root folder can be converted.";
    }
    const commonDirRaw = yield* gitStdout("ContainerLayoutSettings.convert.commonDir", root, [
      "rev-parse",
      "--git-common-dir",
    ]);
    if (commonDirRaw === null || commonDirRaw.length === 0) {
      return "Could not determine the repository's Git directory.";
    }
    const commonDir = path.resolve(physicalRoot, commonDirRaw);
    if (path.basename(commonDir) !== ".git" || path.dirname(commonDir) !== physicalRoot) {
      return "Only a repository's main checkout can be converted.";
    }
    if (yield* isInsideGitWorkTree(fileSystem, path, path.dirname(root))) {
      return "Cannot convert a repository that sits inside another Git repository.";
    }
    return null;
  });

  // The project folder when it is a checkout, else the `main` checkout of a project that is the
  // container itself. Null when neither is a Git checkout.
  const projectCheckout = Effect.fn("ContainerLayoutSettings.projectCheckout")(function* (
    operation: ContainerLayoutError["operation"],
    projectId: ProjectId,
  ) {
    const project = yield* getProjectRow(operation, projectId);
    const workspaceRoot = path.resolve(project.workspaceRoot);
    const rootIsCheckout = yield* isCheckoutRoot(workspaceRoot);
    if (rootIsCheckout === true) return { workspaceRoot, checkout: workspaceRoot };
    const mainCheckout = path.join(workspaceRoot, CONTAINER_MAIN_FOLDER);
    if ((yield* isCheckoutRoot(mainCheckout)) === true) {
      return { workspaceRoot, checkout: mainCheckout };
    }
    // A folder inside a checkout, such as a package of a monorepo.
    return { workspaceRoot, checkout: rootIsCheckout === false ? workspaceRoot : null };
  });

  const readState = Effect.fn("ContainerLayoutSettings.readState")(function* (
    operation: ContainerLayoutError["operation"],
    projectId: ProjectId,
  ) {
    const { workspaceRoot, checkout } = yield* projectCheckout(operation, projectId);
    if (checkout === null) return { workspaceRoot, state: null };
    const commonDir = yield* gitStdout("ContainerLayoutSettings.commonDir", checkout, [
      "rev-parse",
      "--git-common-dir",
    ]);
    if (!commonDir) return { workspaceRoot, state: null };
    // Git reports a relative path from the physical folder, which a symlink can make differ.
    const physicalCwd = yield* realPath(checkout);
    const state = yield* readContainerLayoutState(
      fileSystem,
      path,
      path.resolve(physicalCwd, commonDir),
    );
    return { workspaceRoot, state };
  });

  const toProjectLayout = Effect.fn("ContainerLayoutSettings.toProjectLayout")(function* (
    workspaceRoot: string,
    state: ContainerLayoutState | null,
  ) {
    const reason = unavailableReason(state);
    const convertible =
      reason === "no-main-folder" && (yield* conversionBlocker(workspaceRoot)) === null;
    return settingsOf(state, convertible);
  });

  const save = Effect.fn("ContainerLayoutSettings.save")(function* (
    state: ContainerLayoutState,
    changes: Parameters<typeof mergeContainerFile>[1],
  ) {
    if (state.container === null) return false;
    return yield* updateContainerFile(fileSystem, path, state.container, (file) =>
      // A `.wt` file's values go in first, so changing one setting keeps the others it gave.
      mergeContainerFile(legacyWtFileMigration(file, state.legacy) ?? file.json, changes),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ContainerLayoutError({
            operation: "update",
            detail: "Could not save t3.json beside the main checkout.",
            cause,
          }),
      ),
    );
  });

  const listWorktrees = Effect.fn("ContainerLayoutSettings.listWorktrees")(function* (cwd: string) {
    const nul = yield* git
      .execute({
        operation: "ContainerLayoutSettings.convert.worktreeList",
        cwd,
        args: ["worktree", "list", "--porcelain", "-z"],
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerLayoutError({
              operation: "convert",
              detail: "Could not list Git worktrees.",
              cause,
            }),
        ),
      );
    if (nul.exitCode === 0) return parseWorktreeEntries(nul.stdout);
    const plain = yield* git
      .execute({
        operation: "ContainerLayoutSettings.convert.worktreeListPlain",
        cwd,
        args: ["worktree", "list", "--porcelain"],
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerLayoutError({
              operation: "convert",
              detail: "Could not list Git worktrees.",
              cause,
            }),
        ),
      );
    if (plain.exitCode !== 0) {
      return yield* new ContainerLayoutError({
        operation: "convert",
        detail: "Could not list Git worktrees.",
      });
    }
    return parseWorktreeEntries(plain.stdout.replaceAll("\n", "\0"));
  });

  const read: ContainerLayoutSettings["Service"]["read"] = Effect.fn(
    "ContainerLayoutSettings.read",
  )(function* (projectId) {
    if (!(yield* containerLayoutEnabled)) return DISABLED_SETTINGS;
    const { workspaceRoot, state } = yield* readState("read", projectId);
    return yield* toProjectLayout(workspaceRoot, state);
  });

  const update: ContainerLayoutSettings["Service"]["update"] = Effect.fn(
    "ContainerLayoutSettings.update",
  )(function* (input) {
    const refuse = (detail: string) => new ContainerLayoutError({ operation: "update", detail });
    if (!(yield* containerLayoutEnabled)) return DISABLED_SETTINGS;
    const { workspaceRoot, state } = yield* readState("update", input.projectId);
    if (state === null || unavailableReason(state) !== null) {
      return yield* toProjectLayout(workspaceRoot, state);
    }
    const prefix =
      input.branchPrefix === undefined || input.branchPrefix === ""
        ? null
        : normalizeContainerBranchPrefix(input.branchPrefix);
    if (input.branchPrefix !== undefined && input.branchPrefix !== "" && prefix === null) {
      return yield* refuse(`"${input.branchPrefix}" can't start a branch name.`);
    }
    if (prefix !== null) {
      for (const blocking of branchPrefixPaths(prefix)) {
        const found = yield* gitStdout("ContainerLayoutSettings.prefixBranch", state.mainCheckout, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${blocking}`,
        ]);
        if (found !== null) {
          return yield* refuse(
            `The branch "${blocking}" already exists, so Git can't make branches under "${prefix}/". Choose another prefix.`,
          );
        }
      }
    }
    if (
      input.projectBoard !== undefined &&
      input.projectBoard !== "" &&
      !isProjectBoard(input.projectBoard)
    ) {
      return yield* refuse("Enter the board as owner/number, like octo-org/5.");
    }
    yield* save(state, {
      ...(input.containerLayout === undefined ? {} : { containerLayout: input.containerLayout }),
      ...(input.branchPrefix === undefined ? {} : { worktreeBranchPrefix: prefix }),
      ...(input.projectBoard === undefined
        ? {}
        : { projectBoard: input.projectBoard === "" ? null : input.projectBoard }),
    });
    const updated = yield* readState("update", input.projectId);
    return yield* toProjectLayout(updated.workspaceRoot, updated.state);
  });

  const convert: ContainerLayoutSettings["Service"]["convert"] = Effect.fn(
    "ContainerLayoutSettings.convert",
  )(function* (projectId) {
    const refuse = (detail: string, cause?: unknown) =>
      new ContainerLayoutError({
        operation: "convert",
        detail,
        ...(cause === undefined ? {} : { cause }),
      });

    if (!(yield* containerLayoutEnabled)) {
      return yield* refuse(
        "Worktree workflow tools are off. Turn on Settings > Labs > Worktree workflow tools first.",
      );
    }

    const project = yield* getProjectRow("convert", projectId);
    const root = path.resolve(project.workspaceRoot);
    const blocker = yield* conversionBlocker(root);
    if (blocker !== null) {
      return yield* refuse(blocker);
    }

    const mainCheckout = path.join(root, CONTAINER_MAIN_FOLDER);
    const worktreesDir = path.join(root, CONTAINER_WORKTREES_FOLDER);

    const existingMainOwner = yield* projects
      .findActiveByWorkspaceRoot(mainCheckout)
      .pipe(Effect.mapError((cause) => refuse("Could not check existing projects.", cause)));
    if (Option.isSome(existingMainOwner) && existingMainOwner.value.projectId !== projectId) {
      return yield* refuse(
        `Another project (${existingMainOwner.value.title}) already uses ${mainCheckout}.`,
      );
    }

    const snapshot = yield* projections
      .getShellSnapshot({ projectId })
      .pipe(Effect.mapError((cause) => refuse("Could not inspect active project threads.", cause)));
    const activeThread = [...snapshot.threads, ...snapshot.archivedThreads].find(
      isActiveProjectThread,
    );
    if (activeThread !== undefined) {
      return yield* refuse(
        `Stop or wait for active work on thread "${activeThread.title}" before converting this repository.`,
      );
    }

    const physicalRoot = yield* realPath(root);
    const worktreeEntries = yield* listWorktrees(root);
    const linkedEntries: Array<{ readonly path: string; readonly physicalPath: string }> = [];
    for (const entry of worktreeEntries) {
      if (entry.prunable || entry.bare) continue;
      const entryPhysical = yield* realPath(entry.path);
      if (entryPhysical === physicalRoot) continue;
      linkedEntries.push({ path: entry.path, physicalPath: entryPhysical });
    }

    const checkClean = Effect.fn("ContainerLayoutSettings.convert.checkClean")(function* (
      checkoutPath: string,
      isMain: boolean,
    ) {
      const status = yield* git
        .execute({
          operation: "ContainerLayoutSettings.convert.status",
          cwd: checkoutPath,
          args: ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
          allowNonZeroExit: true,
          timeoutMs: 30_000,
        })
        .pipe(
          Effect.mapError((cause) =>
            refuse(`Could not check Git status in ${checkoutPath}.`, cause),
          ),
        );
      if (status.exitCode !== 0) {
        return yield* refuse(`Could not check Git status in ${checkoutPath}.`);
      }
      if (status.stdout.length > 0) {
        return yield* refuse(
          isMain
            ? "Commit, stash, or remove uncommitted changes in the main checkout before converting."
            : `Commit, stash, or remove uncommitted changes in linked worktree ${checkoutPath} before converting.`,
        );
      }
    });

    yield* checkClean(root, true);
    for (const linked of linkedEntries) {
      yield* checkClean(linked.path, false);
    }

    const token = (yield* random.uuidV4().pipe(Effect.orDie)).slice(0, 8);
    const tempDir = `${root}.t3-container-convert-${token}`;
    if (yield* fileSystem.exists(tempDir).pipe(Effect.orElseSucceed(() => true))) {
      return yield* refuse(`Temporary path ${tempDir} already exists.`);
    }

    yield* fileSystem
      .rename(root, tempDir)
      .pipe(
        Effect.mapError((cause) =>
          refuse(
            "Could not move the repository folder. Close editors, terminals, or dev servers using it and retry.",
            cause,
          ),
        ),
      );

    const rollbackFromTemp = fileSystem.rename(tempDir, root).pipe(Effect.ignore);

    yield* fileSystem.makeDirectory(root).pipe(
      Effect.tapError(() => rollbackFromTemp),
      Effect.mapError((cause) => refuse(`Could not recreate ${root}.`, cause)),
    );

    yield* fileSystem.rename(tempDir, mainCheckout).pipe(
      Effect.tapError(() =>
        fileSystem.remove(root).pipe(Effect.ignore, Effect.andThen(rollbackFromTemp)),
      ),
      Effect.mapError((cause) => refuse(`Could not move repository into ${mainCheckout}.`, cause)),
    );

    yield* fileSystem.makeDirectory(worktreesDir, { recursive: true }).pipe(
      Effect.tapError(() =>
        fileSystem
          .rename(mainCheckout, tempDir)
          .pipe(
            Effect.andThen(fileSystem.remove(root)),
            Effect.andThen(fileSystem.rename(tempDir, root)),
            Effect.ignore,
          ),
      ),
      Effect.mapError((cause) => refuse(`Could not create ${worktreesDir}.`, cause)),
    );

    const repairedWorktrees: Array<string> = [];
    if (linkedEntries.length > 0) {
      const physicalMainCheckout = yield* realPath(mainCheckout);
      const movedPaths = linkedEntries.map((entry) => {
        const prefix = `${physicalRoot}${path.sep}`;
        if (entry.physicalPath.startsWith(prefix)) {
          return path.join(physicalMainCheckout, entry.physicalPath.slice(prefix.length));
        }
        return entry.path;
      });
      const repair = yield* git
        .execute({
          operation: "ContainerLayoutSettings.convert.repair",
          cwd: mainCheckout,
          args: ["worktree", "repair", ...movedPaths],
          allowNonZeroExit: true,
          timeoutMs: 30_000,
        })
        .pipe(
          Effect.mapError((cause) =>
            refuse("Moved the repository, but failed to repair linked worktrees.", cause),
          ),
        );
      if (repair.exitCode !== 0) {
        return yield* refuse(
          repair.stderr.trim() || "Moved the repository, but failed to repair linked worktrees.",
        );
      }
      repairedWorktrees.push(...movedPaths);
    }

    yield* updateContainerFile(fileSystem, path, root, (file) =>
      mergeContainerFile(file.json, { containerLayout: true }),
    ).pipe(
      Effect.mapError((cause) =>
        refuse("Moved the repository, but could not write t3.json beside main/.", cause),
      ),
    );

    const updateCommandId = CommandId.make(
      `container-layout-convert:${yield* random.uuidV4().pipe(Effect.orDie)}`,
    );
    yield* projectService
      .update({
        commandId: updateCommandId,
        projectId,
        workspaceRoot: mainCheckout,
        title: project.title,
      })
      .pipe(
        Effect.mapError((cause) =>
          refuse("Moved the repository, but could not update the project path in T3 Code.", cause),
        ),
      );

    const updated = yield* readState("convert", projectId);
    return {
      layout: yield* toProjectLayout(updated.workspaceRoot, updated.state),
      container: root,
      mainCheckout,
      previousWorkspaceRoot: root,
      repairedWorktrees,
    };
  });

  return ContainerLayoutSettings.of({ read, update, convert });
});

export const layer = Layer.effect(ContainerLayoutSettings, make);
