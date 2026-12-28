import { ContainerFile } from "@t3tools/contracts/containerLayout";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  formatStaticBranchPrefix,
  isTemporaryWorktreeBranch,
  WORKTREE_BRANCH_PREFIX,
} from "@t3tools/shared/git";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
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

export interface GitWorktreeListEntry {
  readonly path: string;
  readonly branch: string | null;
  readonly bare: boolean;
  readonly prunable: boolean;
  readonly locked: boolean;
}

/** Parses NUL-delimited `git worktree list --porcelain -z` output (or newline-normalized fallback). */
export function parseWorktreeListPorcelain(stdout: string): ReadonlyArray<GitWorktreeListEntry> {
  const entries: Array<GitWorktreeListEntry> = [];
  for (const record of stdout.split("\0\0")) {
    if (record.length === 0) continue;
    let worktreePath: string | null = null;
    let branch: string | null = null;
    let bare = false;
    let prunable = false;
    let locked = false;
    for (const field of record.split("\0")) {
      if (field.startsWith("worktree ")) {
        worktreePath = field.slice("worktree ".length);
      } else if (field.startsWith("branch refs/heads/")) {
        branch = field.slice("branch refs/heads/".length);
      } else if (field === "bare") {
        bare = true;
      } else if (field === "prunable" || field.startsWith("prunable ")) {
        prunable = true;
      } else if (field === "locked" || field.startsWith("locked ")) {
        locked = true;
      }
    }
    if (worktreePath !== null) {
      entries.push({ path: worktreePath, branch, bare, prunable, locked });
    }
  }
  return entries;
}

/** Legacy `.wt` container file in git-config format. Read, never written. */
const LEGACY_WT_FILE_NAME = ".wt";

export interface LegacyWtFile {
  readonly name: string | null;
  /** A GitHub Projects board as `owner/number`. */
  readonly project: string | null;
}

/**
 * `missing` and `json` files can be saved. A `lenient` one parses only with comments, trailing
 * commas or a byte order mark, which a save would drop. `invalid`, `unreadable` and `symlink`
 * files are neither read nor replaced.
 */
export type ContainerFileStatus =
  | "missing"
  | "json"
  | "lenient"
  | "invalid"
  | "unreadable"
  | "symlink";

export interface ContainerFileContents {
  readonly status: ContainerFileStatus;
  /** The file as a JSON object, or null when it is not one or wasn't read. */
  readonly json: Readonly<Record<string, unknown>> | null;
  readonly settings: ContainerFile;
}

export type WritableContainerFile = ContainerFileContents & {
  readonly json: Readonly<Record<string, unknown>>;
};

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
// Read as upstream reads t3.json, with comments and trailing commas allowed.
const decodeLenientJson = Schema.decodeUnknownOption(fromLenientJson(Schema.Unknown));

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const unreadFile = (status: ContainerFileStatus): ContainerFileContents => ({
  status,
  json: null,
  settings: {},
});

const parsesAsStrictJson = (contents: string) => {
  try {
    JSON.parse(contents);
    return true;
  } catch {
    return false;
  }
};

/** Reads a container's t3.json, given its contents or null when the file is missing. */
export function parseContainerFile(contents: string | null): ContainerFileContents {
  if (contents === null) return { status: "missing", json: {}, settings: {} };
  const json = Option.getOrNull(decodeLenientJson(contents));
  if (!isJsonObject(json)) return unreadFile("invalid");
  return {
    status: parsesAsStrictJson(contents) ? "json" : "lenient",
    json,
    settings: Option.getOrElse(decodeContainerFile(json), (): ContainerFile => ({})),
  };
}

export const isWritableContainerFile = (
  file: ContainerFileContents,
): file is WritableContainerFile =>
  (file.status === "missing" || file.status === "json") && file.json !== null;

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

/** The prefix and each folder above it, as `t3`, `t3/team`. A branch at any of them blocks the prefix. */
export function branchPrefixPaths(prefix: string): ReadonlyArray<string> {
  const segments = prefix.split("/");
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
}

/**
 * The prefixes worktree branches may carry: the layout's and the legacy `wt` prefix,
 * longest first.
 */
export function worktreeBranchPrefixes(layout: ContainerLayout | null): ReadonlyArray<string> {
  return [
    ...new Set([layout?.branchPrefix ?? WORKTREE_BRANCH_PREFIX, WORKTREE_BRANCH_PREFIX]),
  ].toSorted((left, right) => right.length - left.length);
}

/** True when the repository has container-layout markers (`.wt` or `containerLayout` in `t3.json`). */
export function isRecognizedContainerLayoutState(
  state: ContainerLayoutState | null,
): state is ContainerLayoutState {
  return (
    state !== null && (state.legacy !== null || state.file?.settings.containerLayout !== undefined)
  );
}

/** True for branches that cleanup must never delete: `main`, `master`, or the resolved default. */
export function isProtectedDefaultBranchName(
  branchName: string,
  defaultBranch?: string | null,
): boolean {
  return (
    branchName === "main" ||
    branchName === "master" ||
    (defaultBranch != null && defaultBranch.length > 0 && branchName === defaultBranch)
  );
}

/** Strips an active container layout's worktree branch prefix, returning null for opt-out, temporary, or non-prefixed branches. */
export function stripContainerWorktreeBranchPrefix(
  state: ContainerLayoutState | null,
  worktreeBranch: string,
): string | null {
  if (state?.layout == null || isTemporaryWorktreeBranch(worktreeBranch)) {
    return null;
  }
  const prefixes = worktreeBranchPrefixes(state.layout);
  const matched = prefixes.find((prefix) => worktreeBranch.startsWith(`${prefix}/`));
  if (matched === undefined) return null;
  const stripped = worktreeBranch.slice(matched.length + 1);
  return stripped.length > 0 ? stripped : null;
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
  if (
    legacy === null ||
    !isWritableContainerFile(file) ||
    file.settings.containerLayout !== undefined
  ) {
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
 * a temporary `wt/<hex>` name stay as they are, and `staticPrefix`, the static naming setting the
 * name may carry, gives way to the layout's.
 */
export function containerLayoutBranchName(
  branchPrefix: string,
  name: string,
  staticPrefix?: string,
): string {
  if (isTemporaryWorktreeBranch(name) || name.startsWith(`${branchPrefix}/`)) return name;
  const replaced = staticPrefix === undefined ? "" : formatStaticBranchPrefix(staticPrefix);
  const rest = replaced && name.startsWith(`${replaced}/`) ? name.slice(replaced.length + 1) : name;
  // A temporary name that carried the static prefix stays temporary, so it gets no main checkout
  // branch until it is renamed.
  const temporary = `${WORKTREE_BRANCH_PREFIX}/${rest}`;
  if (rest !== name && isTemporaryWorktreeBranch(temporary)) return temporary;
  const prefixed = `${branchPrefix}/${rest}`;
  return isTemporaryWorktreeBranch(prefixed) && rest === name ? name : prefixed;
}

/** Whether `folder` or a folder above it has a `.git` entry. */
export const isInsideGitWorkTree = Effect.fn("isInsideGitWorkTree")(function* (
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
const readLegacyWtFile = Effect.fn("readLegacyWtFile")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  container: string,
): Effect.fn.Return<LegacyWtFile | null> {
  const contents = yield* fileSystem
    .readFileString(path.join(container, LEGACY_WT_FILE_NAME))
    .pipe(Effect.option);
  return Option.isNone(contents) ? null : parseLegacyWtFile(contents.value);
});

const readContainerFile = Effect.fn("readContainerFile")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  container: string,
) {
  const filePath = path.join(container, T3_PROJECT_FILE_NAME);
  // A write would go through the link to its target, which may be a tracked file elsewhere.
  if (Option.isSome(yield* fileSystem.readLink(filePath).pipe(Effect.option))) {
    return unreadFile("symlink");
  }
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.map(parseContainerFile),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(parseContainerFile(null)),
    ),
    Effect.orElseSucceed(() => unreadFile("unreadable")),
  );
});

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
 * time. Writes nothing, returning false, when the container is inside a Git work tree, the file
 * can't be saved, or `change` returns null or the same contents.
 */
export const updateContainerFile = Effect.fn("updateContainerFile")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  container: string,
  change: (file: WritableContainerFile) => Readonly<Record<string, unknown>> | null,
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
      if (!isWritableContainerFile(file)) return false;
      const next = change(file);
      if (next === null) return false;
      const contents = serializeContainerFile(next);
      // Merges keep key order, so equal text means nothing changed.
      if (contents === serializeContainerFile(file.json)) return false;
      yield* writeFileStringAtomically({
        filePath: path.join(key, T3_PROJECT_FILE_NAME),
        contents,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      return true;
    }),
  );
});
