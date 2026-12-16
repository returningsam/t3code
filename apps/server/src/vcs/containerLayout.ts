import { ContainerFile, T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isTemporaryWorktreeBranch, WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/**
 * The container layout: the main checkout at `<container>/main` and worktrees at
 * `<container>/worktrees/<prefix>-<branch>`, each on `<prefix>/<branch>` with a `<branch>` in the
 * main checkout tracking it. `<container>/t3.json` holds the settings outside the repository, and
 * everything here works from the container's files alone, so tools without a server can use it.
 */
export const CONTAINER_MAIN_FOLDER = "main";
export const CONTAINER_WORKTREES_FOLDER = "worktrees";
export const DEFAULT_CONTAINER_BRANCH_PREFIX = WORKTREE_BRANCH_PREFIX;

/** Written by the wt plugin's `/wt:setup` in git-config format. Read, never written. */
const LEGACY_WT_FILE_NAME = ".wt";

export interface LegacyWtFile {
  readonly name: string | null;
  /** A GitHub Projects board as `owner/number`. */
  readonly project: string | null;
}

export interface ContainerFileContents {
  /** The whole file, or null when it exists but is not a JSON object, so it is never replaced. */
  readonly json: Readonly<Record<string, unknown>> | null;
  readonly settings: ContainerFile;
}

export interface ContainerSettings {
  readonly containerLayout: boolean;
  readonly branchPrefix: string;
  readonly projectBoard: string | null;
}

export interface ContainerLayout {
  readonly container: string;
  readonly mainCheckout: string;
  readonly branchPrefix: string;
  readonly projectBoard: string | null;
}

export interface ContainerLayoutState {
  readonly mainCheckout: string;
  /** Null when the main checkout's folder is not named `main`, which the layout needs. */
  readonly container: string | null;
  /** The container is inside a Git work tree, so its t3.json is neither read nor written. */
  readonly insideWorkTree: boolean;
  /** Null when there is no container or it is inside a Git work tree. */
  readonly file: ContainerFileContents | null;
  readonly legacy: LegacyWtFile | null;
  readonly settings: ContainerSettings;
  readonly layout: ContainerLayout | null;
}

function parseGitConfigValue(raw: string): string {
  let value = "";
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === "\\" && index + 1 < raw.length) {
      index += 1;
      const escaped = raw[index]!;
      value += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === "#" || char === ";")) {
      break;
    } else {
      value += char;
    }
  }
  return value.trim();
}

/** The last value of each `section.key` (lowercased) outside subsections, as `git config --get` reads it. */
function readGitConfigEntries(contents: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  let section: string | null = null;
  for (const rawLine of contents.split(/\r?\n/)) {
    let line = rawLine.trim();
    // Git accepts the first setting on the section header's own line.
    const header = /^\[\s*([A-Za-z0-9.-]+)\s*("(?:\\.|[^"\\])*")?\s*\](.*)$/.exec(line);
    if (header) {
      section = header[2] === undefined ? header[1]!.toLowerCase() : null;
      line = header[3]!.trim();
    } else if (line.startsWith("[")) {
      section = null;
      continue;
    }
    if (section === null || line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=(.*))?$/.exec(line);
    if (entry === null) continue;
    entries.set(`${section}.${entry[1]!.toLowerCase()}`, parseGitConfigValue(entry[2] ?? "true"));
  }
  return entries;
}

const nonEmpty = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? null : trimmed;
};

/** Reads `wt.name` and `wt.project` from the contents of a `.wt` file. */
export function parseLegacyWtFile(contents: string): LegacyWtFile {
  const entries = readGitConfigEntries(contents);
  return {
    name: nonEmpty(entries.get("wt.name")),
    project: nonEmpty(entries.get("wt.project")),
  };
}

const decodeContainerFile = Schema.decodeUnknownOption(ContainerFile);

/** Reads a container's t3.json, given its contents or null when the file is missing. */
export function parseContainerFile(contents: string | null): ContainerFileContents {
  if (contents === null) return { json: {}, settings: {} };
  let json: unknown;
  try {
    json = JSON.parse(contents);
  } catch {
    return { json: null, settings: {} };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { json: null, settings: {} };
  }
  return {
    json: json as Record<string, unknown>,
    settings: Option.getOrElse(decodeContainerFile(json), (): ContainerFile => ({})),
  };
}

export const serializeContainerFile = (json: Readonly<Record<string, unknown>>) =>
  `${JSON.stringify(json, null, 2)}\n`;

/** `json` with each change applied, where null removes the key. Other keys stay as they are. */
export function mergeContainerFile(
  json: Readonly<Record<string, unknown>>,
  changes: { readonly [Key in keyof ContainerFile]?: ContainerFile[Key] | null },
): Record<string, unknown> {
  const removed = new Set(
    Object.entries(changes).flatMap(([key, value]) => (value === null ? [key] : [])),
  );
  const merged = Object.fromEntries(Object.entries(json).filter(([key]) => !removed.has(key)));
  for (const [key, value] of Object.entries(changes)) {
    if (value !== null && value !== undefined) merged[key] = value;
  }
  return merged;
}

// What `git check-ref-format --branch` rejects in a name.
function isValidBranchName(name: string): boolean {
  if (
    name === "@" ||
    name.startsWith("-") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("@{") ||
    /[\u0000-\u0020\u007f~^:?*[\\]/.test(name)
  ) {
    return false;
  }
  return name
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** The prefix with surrounding slashes trimmed, or null when `<prefix>/<name>` can't be a branch. */
export function normalizeContainerBranchPrefix(raw: string): string | null {
  const prefix = raw.trim().replace(/^\/+|\/+$/g, "");
  return prefix.length > 0 && isValidBranchName(`${prefix}/x`) ? prefix : null;
}

/** A GitHub Projects board as `owner/number`, e.g. `UseAllFive/16`. */
export function isProjectBoard(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]*\/[1-9][0-9]*$/.test(value);
}

/**
 * The settings a container's files give. Without `containerLayout` in t3.json, a legacy `.wt` file
 * turns the layout on and gives its board.
 */
export function resolveContainerSettings(
  settings: ContainerFile,
  legacy: LegacyWtFile | null,
): ContainerSettings {
  const fallback = settings.containerLayout === undefined ? legacy : null;
  const prefix = nonEmpty(settings.worktreeBranchPrefix);
  return {
    containerLayout: settings.containerLayout ?? fallback !== null,
    branchPrefix:
      (prefix === null ? null : normalizeContainerBranchPrefix(prefix)) ??
      DEFAULT_CONTAINER_BRANCH_PREFIX,
    projectBoard: nonEmpty(settings.projectBoard) ?? fallback?.project ?? null,
  };
}

/**
 * The container file with a legacy `.wt` file's values added, or null when there is nothing to
 * write: no `.wt` file, `containerLayout` already set, or a file that is not a JSON object.
 */
export function legacyWtFileMigration(
  file: ContainerFileContents,
  legacy: LegacyWtFile | null,
): Record<string, unknown> | null {
  if (legacy === null || file.json === null || file.settings.containerLayout !== undefined) {
    return null;
  }
  return mergeContainerFile(file.json, {
    containerLayout: true,
    ...(file.settings.worktreeBranchPrefix === undefined
      ? { worktreeBranchPrefix: DEFAULT_CONTAINER_BRANCH_PREFIX }
      : {}),
    ...(legacy.project !== null && file.settings.projectBoard === undefined
      ? { projectBoard: legacy.project }
      : {}),
  });
}

/**
 * The branch new work uses in the layout: `<prefix>/<name>`. A name already under the prefix and
 * a temporary `wt/<hex>` name stay as they are, and `staticPrefix`, the static naming prefix the
 * name may carry, gives way to the layout's.
 */
export function containerLayoutBranchName(
  branchPrefix: string,
  name: string,
  staticPrefix?: string,
): string {
  if (isTemporaryWorktreeBranch(name) || name.startsWith(`${branchPrefix}/`)) return name;
  const replaced = staticPrefix?.replace(/^\/+|\/+$/g, "");
  const rest = replaced && name.startsWith(`${replaced}/`) ? name.slice(replaced.length + 1) : name;
  const prefixed = `${branchPrefix}/${rest}`;
  // `<prefix>/<8 hex>` reads as a temporary branch, which suits a temporary name that carried the
  // static prefix but not a name of its own.
  return isTemporaryWorktreeBranch(prefixed) && rest === name ? name : prefixed;
}

/** Whether `folder` or a folder above it has a `.git` entry. */
const isInsideGitWorkTree = Effect.fn("isInsideGitWorkTree")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  folder: string,
) {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    const found = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (found) return true;
    if (path.dirname(current) === current) return false;
  }
});

/** The legacy `.wt` file in `container`, or null without one. */
export const readLegacyWtFile = Effect.fn("readLegacyWtFile")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  container: string,
): Effect.fn.Return<LegacyWtFile | null> {
  const contents = yield* fileSystem
    .readFileString(path.join(container, LEGACY_WT_FILE_NAME))
    .pipe(Effect.option);
  return Option.isNone(contents) ? null : parseLegacyWtFile(contents.value);
});

const readContainerFile = (fileSystem: FileSystem.FileSystem, path: Path.Path, container: string) =>
  fileSystem.readFileString(path.join(container, T3_PROJECT_FILE_NAME)).pipe(
    Effect.map(parseContainerFile),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(parseContainerFile(null)),
    ),
    // A file that can't be read can't be safely replaced either.
    Effect.orElseSucceed((): ContainerFileContents => ({ json: null, settings: {} })),
  );

/**
 * The container layout settings of the repository whose common Git directory is `gitCommonDir`.
 * Null for a bare repository or a separate Git directory.
 */
export const readContainerLayoutState = Effect.fn("readContainerLayoutState")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  gitCommonDir: string,
): Effect.fn.Return<ContainerLayoutState | null> {
  if (path.basename(gitCommonDir) !== ".git") return null;
  const mainCheckout = path.dirname(gitCommonDir);
  const container =
    path.basename(mainCheckout) === CONTAINER_MAIN_FOLDER ? path.dirname(mainCheckout) : null;
  const insideWorkTree =
    container !== null && (yield* isInsideGitWorkTree(fileSystem, path, container));
  const file =
    container === null || insideWorkTree
      ? null
      : yield* readContainerFile(fileSystem, path, container);
  const legacy = container === null ? null : yield* readLegacyWtFile(fileSystem, path, container);
  const settings = resolveContainerSettings(file?.settings ?? {}, legacy);
  return {
    mainCheckout,
    container,
    insideWorkTree,
    file,
    legacy,
    settings,
    layout:
      container === null || !settings.containerLayout
        ? null
        : {
            container,
            mainCheckout,
            branchPrefix: settings.branchPrefix,
            projectBoard: settings.projectBoard,
          },
  };
});

const containerFileLocks = new Map<string, Semaphore.Semaphore>();

/**
 * Replaces `<container>/t3.json` with what `change` makes of it, one write per container at a
 * time. Writes nothing, returning false, when the container is inside a Git work tree, the file is
 * not a JSON object, or `change` returns null.
 */
export const updateContainerFile = Effect.fn("updateContainerFile")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  container: string,
  change: (
    file: ContainerFileContents & { readonly json: Readonly<Record<string, unknown>> },
  ) => Readonly<Record<string, unknown>> | null,
) {
  const key = path.resolve(container);
  if (yield* isInsideGitWorkTree(fileSystem, path, key)) return false;
  let lock = containerFileLocks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    containerFileLocks.set(key, lock);
  }
  return yield* lock.withPermit(
    Effect.gen(function* () {
      const file = yield* readContainerFile(fileSystem, path, key);
      if (file.json === null) return false;
      const next = change({ ...file, json: file.json });
      if (next === null) return false;
      yield* writeFileStringAtomically({
        filePath: path.join(key, T3_PROJECT_FILE_NAME),
        contents: serializeContainerFile(next),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      return true;
    }),
  );
});
