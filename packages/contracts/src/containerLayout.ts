import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";

// A key with the wrong type reads as absent instead of discarding the whole file.
const lenientKey = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

export const ContainerScreenshotViewport = Schema.Struct({
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type ContainerScreenshotViewport = typeof ContainerScreenshotViewport.Type;

/** One action on the page before a screen's shot. Exactly one action key per step. */
export const ContainerScreenshotStep = Schema.Union([
  Schema.Struct({ goto: TrimmedNonEmptyString }),
  Schema.Struct({ click: TrimmedNonEmptyString }),
  Schema.Struct({ hover: TrimmedNonEmptyString }),
  Schema.Struct({ fill: TrimmedNonEmptyString, value: Schema.String }),
  Schema.Struct({ select: TrimmedNonEmptyString, value: Schema.String }),
  Schema.Struct({
    press: TrimmedNonEmptyString,
    selector: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    waitForSelector: TrimmedNonEmptyString,
    state: Schema.optionalKey(Schema.Literals(["attached", "detached", "visible", "hidden"])),
  }),
  Schema.Struct({ wait: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
]);
export type ContainerScreenshotStep = typeof ContainerScreenshotStep.Type;

const StringRecord = Schema.Record(Schema.String, Schema.String);

export const ContainerScreenshotScreen = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: lenientKey(Schema.String),
  viewport: lenientKey(ContainerScreenshotViewport),
  dpr: lenientKey(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))),
  colorScheme: lenientKey(Schema.Literals(["light", "dark"])),
  reducedMotion: lenientKey(Schema.Literals(["reduce", "no-preference"])),
  fullPage: lenientKey(Schema.Boolean),
  waitForSelector: lenientKey(TrimmedNonEmptyString),
  settleMs: lenientKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  capMs: lenientKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(100))),
  maskSelectors: lenientKey(Schema.Array(TrimmedNonEmptyString)),
  /** Query parameters added to every page this screen opens. */
  query: lenientKey(StringRecord),
  /** localStorage entries set before the page's own scripts run, on every navigation. */
  localStorage: lenientKey(StringRecord),
  steps: lenientKey(Schema.Array(ContainerScreenshotStep)),
});
export type ContainerScreenshotScreen = typeof ContainerScreenshotScreen.Type;

/** A dev server the runner starts besides `devCommand`, such as an API the app proxies to. */
export const ContainerScreenshotServer = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)),
  command: TrimmedNonEmptyString,
  /** Relative to the runner worktree. */
  cwd: lenientKey(TrimmedNonEmptyString),
  env: lenientKey(StringRecord),
  readyPattern: lenientKey(TrimmedNonEmptyString),
  readyUrl: lenientKey(TrimmedNonEmptyString),
  rebuildPattern: lenientKey(TrimmedNonEmptyString),
  watchPaths: lenientKey(Schema.Array(TrimmedNonEmptyString)),
  restartOnCommit: lenientKey(Schema.Boolean),
});
export type ContainerScreenshotServer = typeof ContainerScreenshotServer.Type;

export const ContainerScreenshotsConfig = Schema.Struct({
  devCommand: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  readyPattern: lenientKey(TrimmedNonEmptyString),
  readyUrl: lenientKey(TrimmedNonEmptyString),
  readyTimeoutMs: lenientKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(100))),
  /** A log line the dev server prints after each rebuild; the runner waits for a new one. */
  rebuildPattern: lenientKey(TrimmedNonEmptyString),
  /** Paths from the repository root whose changes trigger that rebuild. Defaults to all of them. */
  watchPaths: lenientKey(Schema.Array(TrimmedNonEmptyString)),
  /** Restart on every commit change, for a server that doesn't rebuild when files change. */
  restartOnCommit: lenientKey(Schema.Boolean),
  installCommand: lenientKey(TrimmedNonEmptyString),
  lockfiles: lenientKey(Schema.Array(TrimmedNonEmptyString)),
  env: lenientKey(StringRecord),
  captureCommand: lenientKey(TrimmedNonEmptyString),
  chromeExecutable: lenientKey(TrimmedNonEmptyString),
  worktreeName: lenientKey(TrimmedNonEmptyString),
  screens: lenientKey(Schema.Array(ContainerScreenshotScreen)),
  servers: lenientKey(Schema.Array(ContainerScreenshotServer)),
});
export type ContainerScreenshotsConfig = typeof ContainerScreenshotsConfig.Type;

/**
 * The container layout keys in `<container>/t3.json`, the folder outside the repository that
 * holds the main checkout at `main/` and worktrees at `worktrees/`. With the layout on, worktrees
 * go on `<worktreeBranchPrefix>/<name>` branches that a `<name>` in the main checkout tracks.
 * Unknown keys are ignored and kept on write.
 */
export const ContainerFile = Schema.Struct({
  containerLayout: lenientKey(Schema.Boolean),
  worktreeBranchPrefix: lenientKey(Schema.String),
  /** A GitHub Projects board as `owner/number`. */
  projectBoard: lenientKey(Schema.String),
  /** Screenshot runner configuration, read only outside a Git work tree. */
  screenshots: lenientKey(ContainerScreenshotsConfig),
});
export type ContainerFile = typeof ContainerFile.Type;

/**
 * Why a project's container file can't be saved: the Labs worktree workflow switch is off, the
 * project is not a Git checkout, its main checkout's folder is not named `main`, or the container
 * is inside a Git work tree. Otherwise the container's t3.json is not a JSON object, has comments
 * or trailing commas a save would drop, can't be read, or is a symbolic link.
 */
export const ContainerLayoutUnavailableReason = Schema.Literals([
  "worktree-workflow-off",
  "not-git",
  "no-main-folder",
  "inside-work-tree",
  "invalid-file",
  "commented-file",
  "unreadable-file",
  "symlink-file",
]);
export type ContainerLayoutUnavailableReason = typeof ContainerLayoutUnavailableReason.Type;

export const ProjectContainerLayoutInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectContainerLayoutInput = typeof ProjectContainerLayoutInput.Type;

export const ProjectContainerLayout = Schema.Struct({
  /** Null when the settings can be saved. */
  unavailable: Schema.NullOr(ContainerLayoutUnavailableReason),
  /** True when the project is a main checkout that can be converted into `main/` + `worktrees/`. */
  convertible: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  containerLayout: Schema.Boolean,
  branchPrefix: Schema.String,
  projectBoard: Schema.NullOr(Schema.String),
  /** A legacy `.wt` file sits in the container. */
  legacyWtFile: Schema.Boolean,
});
export type ProjectContainerLayout = typeof ProjectContainerLayout.Type;

export const ProjectConvertToContainerLayoutInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectConvertToContainerLayoutInput = typeof ProjectConvertToContainerLayoutInput.Type;

export const ProjectConvertToContainerLayoutResult = Schema.Struct({
  layout: ProjectContainerLayout,
  container: Schema.String,
  mainCheckout: Schema.String,
  previousWorkspaceRoot: Schema.String,
  repairedWorktrees: Schema.Array(Schema.String),
});
export type ProjectConvertToContainerLayoutResult =
  typeof ProjectConvertToContainerLayoutResult.Type;

export const ProjectUpdateContainerLayoutInput = Schema.Struct({
  projectId: ProjectId,
  containerLayout: Schema.optionalKey(Schema.Boolean),
  /** Empty goes back to the default prefix. */
  branchPrefix: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(64))),
  /** Empty clears the board. */
  projectBoard: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(128))),
});
export type ProjectUpdateContainerLayoutInput = typeof ProjectUpdateContainerLayoutInput.Type;

export class ContainerLayoutError extends Schema.TaggedError<ContainerLayoutError>()(
  "ContainerLayoutError",
  {
    operation: Schema.Literals(["read", "update", "convert"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
