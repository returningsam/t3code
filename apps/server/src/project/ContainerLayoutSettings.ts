import {
  ContainerLayoutError,
  type ContainerLayoutUnavailableReason,
  type ProjectContainerLayout,
  type ProjectId,
  type ProjectUpdateContainerLayoutInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  CONTAINER_MAIN_FOLDER,
  type ContainerLayoutState,
  DEFAULT_CONTAINER_BRANCH_PREFIX,
  isProjectBoard,
  legacyWtFileMigration,
  mergeContainerFile,
  normalizeContainerBranchPrefix,
  readContainerLayoutState,
  updateContainerFile,
} from "../vcs/containerLayout.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/**
 * A project's container layout settings, which live in `<container>/t3.json` beside its main
 * checkout so the wt CLI and other checkouts read the same values.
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
  }
>()("t3/project/ContainerLayoutSettings") {}

const unavailableReason = (
  state: ContainerLayoutState | null,
): ContainerLayoutUnavailableReason | null =>
  state === null
    ? "not-git"
    : state.container === null
      ? "no-main-folder"
      : state.insideWorkTree
        ? "inside-work-tree"
        : state.file?.json == null
          ? "invalid-file"
          : null;

const settingsOf = (state: ContainerLayoutState | null): ProjectContainerLayout => ({
  unavailable: unavailableReason(state),
  containerLayout: state?.layout != null,
  branchPrefix: state?.settings.branchPrefix ?? DEFAULT_CONTAINER_BRANCH_PREFIX,
  projectBoard: state?.settings.projectBoard ?? null,
  legacyWtFile: state?.legacy != null,
});

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const gitStdout = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation, cwd, args, allowNonZeroExit: true, timeoutMs: 5_000 }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
      Effect.orElseSucceed(() => null),
    );
  const isCheckoutRoot = Effect.fn("ContainerLayoutSettings.isCheckoutRoot")(function* (
    folder: string,
  ) {
    if (!(yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => false)))) return null;
    const root = yield* gitStdout("ContainerLayoutSettings.checkoutRoot", folder, [
      "rev-parse",
      "--show-toplevel",
    ]);
    if (root === null) return null;
    const real = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    return (yield* real(root)) === (yield* real(folder));
  });

  // The project folder when it is a checkout, else the `main` checkout of a project that is the
  // container itself. Null when neither is a Git checkout.
  const projectCheckout = Effect.fn("ContainerLayoutSettings.projectCheckout")(function* (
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
    const workspaceRoot = path.resolve(project.value.workspaceRoot);
    const rootIsCheckout = yield* isCheckoutRoot(workspaceRoot);
    if (rootIsCheckout === true) return workspaceRoot;
    const mainCheckout = path.join(workspaceRoot, CONTAINER_MAIN_FOLDER);
    if ((yield* isCheckoutRoot(mainCheckout)) === true) return mainCheckout;
    // A folder inside a checkout, such as a package of a monorepo.
    return rootIsCheckout === false ? workspaceRoot : null;
  });

  const readState = Effect.fn("ContainerLayoutSettings.readState")(function* (
    operation: ContainerLayoutError["operation"],
    projectId: ProjectId,
  ) {
    const cwd = yield* projectCheckout(operation, projectId);
    if (cwd === null) return null;
    const commonDir = yield* gitStdout("ContainerLayoutSettings.commonDir", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    return commonDir === null ? null : yield* readContainerLayoutState(fileSystem, path, commonDir);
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

  const read: ContainerLayoutSettings["Service"]["read"] = Effect.fn(
    "ContainerLayoutSettings.read",
  )(function* (projectId) {
    const state = yield* readState("read", projectId);
    if (state === null || unavailableReason(state) !== null) return settingsOf(state);
    if (state.file !== null && legacyWtFileMigration(state.file, state.legacy) !== null) {
      yield* save(state, {}).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("could not copy the .wt file's settings into t3.json", { cause }),
        ),
      );
      return settingsOf(yield* readState("read", projectId));
    }
    return settingsOf(state);
  });

  const update: ContainerLayoutSettings["Service"]["update"] = Effect.fn(
    "ContainerLayoutSettings.update",
  )(function* (input) {
    const refuse = (detail: string) => new ContainerLayoutError({ operation: "update", detail });
    const state = yield* readState("update", input.projectId);
    if (state === null || unavailableReason(state) !== null) return settingsOf(state);
    const prefix =
      input.branchPrefix === undefined || input.branchPrefix === ""
        ? null
        : normalizeContainerBranchPrefix(input.branchPrefix);
    if (input.branchPrefix !== undefined && input.branchPrefix !== "" && prefix === null) {
      return yield* refuse(`"${input.branchPrefix}" can't start a branch name.`);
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
    return settingsOf(yield* readState("update", input.projectId));
  });

  return ContainerLayoutSettings.of({ read, update });
});

export const layer = Layer.effect(ContainerLayoutSettings, make);
