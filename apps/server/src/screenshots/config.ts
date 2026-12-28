// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for repo hash keys and node:fs to move legacy caches.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  ContainerScreenshotScreen,
  ContainerScreenshotsConfig,
} from "@t3tools/contracts/containerLayout";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  type ContainerLayoutState,
  isInsideGitWorkTree,
  parseContainerFile,
  readContainerLayoutState,
} from "../vcs/containerLayout.ts";

export const SCREENSHOTS_CONTAINER_CACHE_DIR = ".t3-shots";
export const LEGACY_WT_SHOTS_CACHE_DIR = ".wt-shots";
export const DEFAULT_SCREENSHOTS_WORKTREE_NAME = "shots-runner";
export const DEFAULT_SCREENSHOTS_LOCKFILES: ReadonlyArray<string> = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package.json",
];

/** Deterministic 16-hex-char directory key for non-container fallback caches. */
function resolveScreenshotsRepoHash(mainCheckout: string, path: Path.Path): string {
  const normalized = path.resolve(mainCheckout);
  return NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** Fallback cache directory `<stateDir>/screenshots/<repo-hash>` for non-container repos. */
export function resolveFallbackScreenshotsCacheDir(
  stateDir: string,
  mainCheckout: string,
  path: Path.Path,
): string {
  return path.join(stateDir, "screenshots", resolveScreenshotsRepoHash(mainCheckout, path));
}

/**
 * Resolves the screenshot cache root for a repository:
 * - `<container>/.t3-shots` when a container exists outside any Git work tree
 * - `<stateDir>/screenshots/<repo-hash>` otherwise
 */
function resolveScreenshotsCacheDir(input: {
  readonly container: string | null;
  readonly insideWorkTree: boolean;
  readonly mainCheckout: string;
  readonly stateDir: string;
  readonly path: Path.Path;
}): string {
  if (input.container !== null && !input.insideWorkTree) {
    return input.path.join(input.container, SCREENSHOTS_CONTAINER_CACHE_DIR);
  }
  return resolveFallbackScreenshotsCacheDir(input.stateDir, input.mainCheckout, input.path);
}

export interface ScreenshotsConfigReadResult {
  readonly state: ContainerLayoutState;
  readonly cacheDir: string;
  readonly configPath: string | null;
  readonly config: ContainerScreenshotsConfig | null;
  /** Keys in the raw `screenshots` block the lenient parser ignored, as `a.b[0].c` paths. */
  readonly ignoredKeys: ReadonlyArray<string>;
  readonly refusedInsideWorkTree: boolean;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Lists every key in `raw` that `decoded` lacks. `t3.json` reads each optional key leniently, so a
 * typo or a wrong type silently drops a key (or a whole `steps` list) instead of failing.
 */
function findIgnoredKeys(raw: unknown, decoded: unknown, prefix = ""): Array<string> {
  if (Array.isArray(raw)) {
    if (!Array.isArray(decoded)) return prefix.length > 0 ? [prefix] : [];
    return raw.flatMap((item, index) =>
      findIgnoredKeys(item, decoded[index], `${prefix}[${index}]`),
    );
  }
  if (!isPlainObject(raw)) return [];
  if (!isPlainObject(decoded)) return prefix.length > 0 ? [prefix] : [];
  return Object.entries(raw).flatMap(([key, value]) => {
    const keyPath = prefix.length > 0 ? `${prefix}.${key}` : key;
    return Object.hasOwn(decoded, key) ? findIgnoredKeys(value, decoded[key], keyPath) : [keyPath];
  });
}

const decodeScreens = Schema.decodeUnknownExit(Schema.Array(ContainerScreenshotScreen));
const decodeScreenshotsConfig = Schema.decodeUnknownExit(ContainerScreenshotsConfig);

function readJsonFile(filePath: string, label: string): unknown {
  let text: string;
  try {
    text = NodeFS.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label} ${filePath}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} ${filePath} is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

function rejectIgnoredKeys(raw: unknown, decoded: unknown, label: string, filePath: string): void {
  const ignored = findIgnoredKeys(raw, decoded);
  if (ignored.length > 0) {
    throw new Error(
      `${label} ${filePath} has keys that are unknown or have the wrong type: ${ignored.join(", ")}`,
    );
  }
}

/** Reads a JSON array of screens for one capture, rejecting anything the schema would drop. */
export function readScreensFile(filePath: string): ReadonlyArray<ContainerScreenshotScreen> {
  const raw = readJsonFile(filePath, "Screens file");
  const decoded = decodeScreens(raw);
  if (Exit.isFailure(decoded)) {
    throw new Error(
      `Screens file ${filePath} is not a list of screens: ${Cause.pretty(decoded.cause)}`,
    );
  }
  rejectIgnoredKeys(raw, decoded.value, "Screens file", filePath);
  return decoded.value;
}

/** Reads a `screenshots` block for `<container>/t3.json`, rejecting anything the schema would drop. */
export function readScreenshotsConfigFile(filePath: string): {
  readonly raw: Readonly<Record<string, unknown>>;
  readonly config: ContainerScreenshotsConfig;
} {
  const raw = readJsonFile(filePath, "Screenshots config");
  const decoded = decodeScreenshotsConfig(raw);
  if (Exit.isFailure(decoded) || !isPlainObject(raw)) {
    throw new Error(
      `Screenshots config ${filePath} is not a valid "screenshots" block${
        Exit.isFailure(decoded) ? `: ${Cause.pretty(decoded.cause)}` : "."
      }`,
    );
  }
  rejectIgnoredKeys(raw, decoded.value, "Screenshots config", filePath);
  return { raw, config: decoded.value };
}

const DEFAULT_WT_SHOTS_DIR = [".cache", "wt-shots"] as const;
const LEGACY_RUNNER_DIR = "runner";
const LEGACY_TMP_DIR = "tmp";
/** Where the retired wt runner scripts land, so a first run can read their dev commands and ports. */
export const MIGRATED_WT_RUNNER_DIR = "wt-runner";

export interface ScreenshotsCacheMigration {
  readonly from: string;
  readonly to: string;
  readonly moved: ReadonlyArray<string>;
  /** Entries left in `from` because `to` already had one with that name. */
  readonly kept: ReadonlyArray<string>;
  /** Live wt dev server PIDs that kept the whole source in place. */
  readonly livePids: ReadonlyArray<number>;
}

function isRealDirectory(target: string): boolean {
  try {
    return NodeFS.lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/** PIDs in wt's `runner/*.pid` files that still run, meaning a wt session may be mid-capture. */
function liveLegacyRunnerPids(source: string): Array<number> {
  const runnerDir = NodePath.join(source, LEGACY_RUNNER_DIR);
  let names: Array<string>;
  try {
    names = NodeFS.readdirSync(runnerDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".pid"))
    .flatMap((name) => {
      let pid = Number.NaN;
      try {
        pid = Number.parseInt(NodeFS.readFileSync(NodePath.join(runnerDir, name), "utf8"), 10);
      } catch {
        return [];
      }
      return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) ? [pid] : [];
    });
}

function moveEntry(from: string, to: string): void {
  try {
    NodeFS.renameSync(from, to);
    return;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EXDEV")) throw error;
  }
  // Across devices: copy under a temporary name so a failed copy never looks like a finished one.
  const partial = NodePath.join(
    NodePath.dirname(to),
    `.migrating-${process.pid}-${NodePath.basename(to)}`,
  );
  try {
    NodeFS.cpSync(from, partial, { recursive: true, verbatimSymlinks: true });
    NodeFS.renameSync(partial, to);
  } catch (error) {
    NodeFS.rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  NodeFS.rmSync(from, { recursive: true, force: true });
}

/** Moves each entry of `source` into `target`, merging `tmp/` and keeping names `target` has. */
function moveEntries(
  source: string,
  target: string,
  rename: (name: string) => string,
  prefix: string,
): { readonly moved: Array<string>; readonly kept: Array<string> } {
  const moved: Array<string> = [];
  const kept: Array<string> = [];
  for (const name of NodeFS.readdirSync(source).toSorted()) {
    const from = NodePath.join(source, name);
    const destName = rename(name);
    const dest = NodePath.join(target, destName);
    if (!NodeFS.existsSync(dest)) {
      moveEntry(from, dest);
      moved.push(`${prefix}${destName}`);
    } else if (name === LEGACY_TMP_DIR && prefix === "" && isRealDirectory(from)) {
      const inner = moveEntries(from, dest, (child) => child, `${name}/`);
      moved.push(...inner.moved);
      kept.push(...inner.kept);
      if (inner.kept.length === 0) NodeFS.rmSync(from, { recursive: true, force: true });
    } else {
      kept.push(`${prefix}${name}`);
    }
  }
  return { moved, kept };
}

/**
 * Moves screenshot caches the retired wt screenshots skill kept (`<container>/.wt-shots` and, for a
 * repo its `.wt` file names, `~/.cache/wt-shots/<name>`) into `<container>/.t3-shots`. Its
 * `runner/` folder becomes `wt-runner/`, since `.t3-shots/runner/` holds T3's own server records.
 * A source whose wt dev servers still run is left alone.
 */
export function migrateLegacyScreenshotsCaches(input: {
  readonly container: string;
  readonly legacyName: string | null;
  readonly homeDir: string;
  readonly wtShotsDir?: string | undefined;
}): ReadonlyArray<ScreenshotsCacheMigration> {
  const target = NodePath.join(input.container, SCREENSHOTS_CONTAINER_CACHE_DIR);
  const sources = [NodePath.join(input.container, LEGACY_WT_SHOTS_CACHE_DIR)];
  if (input.legacyName !== null) {
    const wtShotsRoot =
      input.wtShotsDir !== undefined && input.wtShotsDir.trim().length > 0
        ? NodePath.resolve(input.wtShotsDir.trim())
        : NodePath.join(input.homeDir, ...DEFAULT_WT_SHOTS_DIR);
    const homeCache = NodePath.join(wtShotsRoot, input.legacyName);
    if (NodePath.dirname(homeCache) === wtShotsRoot) sources.push(homeCache);
  }

  const migrations: Array<ScreenshotsCacheMigration> = [];
  for (const source of sources) {
    if (!isRealDirectory(source)) continue;
    const livePids = liveLegacyRunnerPids(source);
    if (livePids.length > 0) {
      migrations.push({ from: source, to: target, moved: [], kept: [], livePids });
      continue;
    }
    NodeFS.mkdirSync(target, { recursive: true });
    const { moved, kept } = moveEntries(
      source,
      target,
      (name) => (name === LEGACY_RUNNER_DIR ? MIGRATED_WT_RUNNER_DIR : name),
      "",
    );
    try {
      NodeFS.rmdirSync(source);
    } catch {
      // Not empty: kept entries, or files written since the listing. The next setup retries.
    }
    if (moved.length > 0 || kept.length > 0) {
      migrations.push({ from: source, to: target, moved, kept, livePids: [] });
    }
  }
  return migrations;
}

/**
 * Reads screenshot runner configuration strictly from `<container>/t3.json` outside any Git work
 * tree. Never reads a `t3.json` file located inside a Git repository checkout.
 */
export const readScreenshotsConfigForRepo = Effect.fn("screenshots.readConfigForRepo")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  input: {
    readonly gitCommonDir: string;
    readonly stateDir: string;
  },
) {
  const state = yield* readContainerLayoutState(fileSystem, path, input.gitCommonDir);
  if (state === null) return null;

  const cacheDir = resolveScreenshotsCacheDir({
    container: state.container,
    insideWorkTree: state.insideWorkTree,
    mainCheckout: state.mainCheckout,
    stateDir: input.stateDir,
    path,
  });

  if (state.container === null) {
    const committedFile = path.join(state.mainCheckout, T3_PROJECT_FILE_NAME);
    const hasCommittedFile = yield* fileSystem
      .exists(committedFile)
      .pipe(Effect.orElseSucceed(() => false));
    return {
      state,
      cacheDir,
      configPath: null,
      config: null,
      ignoredKeys: [],
      refusedInsideWorkTree: hasCommittedFile,
    } satisfies ScreenshotsConfigReadResult;
  }

  if (state.insideWorkTree) {
    const containerFile = path.join(state.container, T3_PROJECT_FILE_NAME);
    const hasContainerFile = yield* fileSystem
      .exists(containerFile)
      .pipe(Effect.orElseSucceed(() => false));
    return {
      state,
      cacheDir,
      configPath: null,
      config: null,
      ignoredKeys: [],
      refusedInsideWorkTree: hasContainerFile,
    } satisfies ScreenshotsConfigReadResult;
  }

  const configPath = path.join(state.container, T3_PROJECT_FILE_NAME);
  const config = state.file?.settings.screenshots ?? null;
  const raw = state.file?.json?.screenshots;
  return {
    state,
    cacheDir,
    configPath,
    config,
    ignoredKeys: raw === undefined ? [] : findIgnoredKeys(raw, config ?? undefined),
    refusedInsideWorkTree: false,
  } satisfies ScreenshotsConfigReadResult;
});

/**
 * Direct container-folder config reader for explicit container paths.
 * Refuses to read `t3.json` if `container` lies inside any Git work tree.
 */
export const readContainerScreenshotsConfig = Effect.fn("screenshots.readContainerConfig")(
  function* (fileSystem: FileSystem.FileSystem, path: Path.Path, container: string) {
    const resolved = path.resolve(container);
    if (yield* isInsideGitWorkTree(fileSystem, path, resolved)) {
      return { config: null, refusedInsideWorkTree: true } as const;
    }
    const filePath = path.join(resolved, T3_PROJECT_FILE_NAME);
    const isSymlink = yield* fileSystem.readLink(filePath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isSymlink) {
      return { config: null, refusedInsideWorkTree: false } as const;
    }
    const contents = yield* fileSystem.readFileString(filePath).pipe(
      Effect.map((text) => text as string | null),
      Effect.orElseSucceed(() => null),
    );
    const parsed = parseContainerFile(contents);
    return {
      config: parsed.settings.screenshots ?? null,
      refusedInsideWorkTree: false,
    } as const;
  },
);
