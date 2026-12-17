// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic repo hash keys.
import * as NodeCrypto from "node:crypto";
import { type ContainerScreenshotsConfig, T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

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
  readonly refusedInsideWorkTree: boolean;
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
      refusedInsideWorkTree: hasContainerFile,
    } satisfies ScreenshotsConfigReadResult;
  }

  const configPath = path.join(state.container, T3_PROJECT_FILE_NAME);
  return {
    state,
    cacheDir,
    configPath,
    config: state.file?.settings.screenshots ?? null,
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
