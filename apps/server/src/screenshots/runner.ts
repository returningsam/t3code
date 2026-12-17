// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off -- Manages runner worktree, dev server PID lifecycle, HTTP readiness probes, and per-pass heavy queue locking.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ContainerScreenshotsConfig } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { runHeavyJob, withHeavyQueueLock } from "../heavyQueue/heavyQueueCore.ts";
import {
  CONTAINER_MAIN_FOLDER,
  CONTAINER_WORKTREES_FOLDER,
  parseWorktreeListPorcelain,
  worktreeBranchPrefixes,
} from "../vcs/containerLayout.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { captureScreensWithPlaywright, type CapturedScreenResult } from "./browserCapture.ts";
import {
  DEFAULT_SCREENSHOTS_LOCKFILES,
  DEFAULT_SCREENSHOTS_WORKTREE_NAME,
  readScreenshotsConfigForRepo,
} from "./config.ts";

export class ScreenshotsRunnerError extends Schema.TaggedError<ScreenshotsRunnerError>()(
  "ScreenshotsRunnerError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isScreenshotsRunnerError = Schema.is(ScreenshotsRunnerError);

const toRunnerError = (cause: unknown): ScreenshotsRunnerError =>
  isScreenshotsRunnerError(cause)
    ? cause
    : new ScreenshotsRunnerError({
        detail: cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause),
        cause,
      });

interface RunnerServerRecord {
  readonly pid: number;
  readonly pgid: number | null;
  readonly lstart: string | null;
  readonly detached: boolean;
  readonly sha: string;
  readonly url: string;
  readonly worktreePath: string;
  readonly startedAt: string;
}

interface ProcessIdentity {
  readonly pgid: number;
  readonly lstart: string;
}

export interface ScreenshotsRunnerCaptureOptions {
  readonly sha: string;
  readonly outDir: string;
  readonly screens?: ReadonlyArray<string> | undefined;
  readonly stateDir: string;
  readonly baseDir?: string | undefined;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly lockPath?: string | undefined;
  readonly holderPath?: string | undefined;
  readonly onLine?: ((line: string) => void) | undefined;
  /** Test seam: replaces the capture pass body while keeping the exact per-pass heavy lock. */
  readonly capturePassOverride?:
    | ((context: {
        readonly sha: string;
        readonly outDir: string;
        readonly worktreePath: string;
        readonly config: ContainerScreenshotsConfig;
        readonly screens?: ReadonlyArray<string> | undefined;
      }) => Promise<ReadonlyArray<CapturedScreenResult>>)
    | undefined;
}

export interface ScreenshotsRunnerCaptureResult {
  readonly sha: string;
  readonly outDir: string;
  readonly cacheDir: string;
  readonly worktreePath: string;
  readonly waitedMs: number;
  readonly screens: ReadonlyArray<CapturedScreenResult>;
}

export interface ScreenshotsRunnerDownOptions {
  readonly stateDir: string;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface ScreenshotsRunnerDownResult {
  readonly cacheDir: string;
  readonly stopped: boolean;
  readonly pid: number | null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function runGitSync(
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
  const result = NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    env: unsetInheritedRepositoryEnv(env, platform),
    encoding: "utf8",
  });
  if (result.error) {
    return { code: 1, stdout: "", stderr: result.error.message };
  }
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function requireGitSync(
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const result = runGitSync(cwd, args, env, platform);
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed.`,
    );
  }
  return result.stdout.trim();
}

function discoverGitCommonDirSync(
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const resolveAt = (dir: string): string | null => {
    const res = runGitSync(dir, ["rev-parse", "--git-common-dir"], env, platform);
    if (res.code !== 0) return null;
    const raw = res.stdout.trim();
    if (!raw) return null;
    const physical = NodeFS.realpathSync(dir);
    const resolved = NodePath.resolve(physical, raw);
    try {
      return NodeFS.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };

  const direct = resolveAt(cwd);
  if (direct !== null) {
    const bare = runGitSync(
      cwd,
      ["rev-parse", "--is-bare-repository"],
      env,
      platform,
    ).stdout.trim();
    if (bare === "true" || NodePath.basename(direct) !== ".git") {
      throw new Error("Bare repositories are not supported.");
    }
    return direct;
  }

  const mainDir = NodePath.join(cwd, CONTAINER_MAIN_FOLDER);
  if (NodeFS.existsSync(mainDir) && NodeFS.statSync(mainDir).isDirectory()) {
    const mainCommon = resolveAt(mainDir);
    if (mainCommon !== null) {
      const physicalMain = NodeFS.realpathSync(mainDir);
      if (NodePath.dirname(mainCommon) === physicalMain) {
        return mainCommon;
      }
    }
  }

  throw new Error("Not in a Git repository.");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function readProcessIdentity(pid: number, platform: NodeJS.Platform): ProcessIdentity | null {
  if (platform === "win32" || !Number.isInteger(pid) || pid <= 0) return null;
  const result = NodeChildProcess.spawnSync("ps", ["-o", "pgid=,lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 2_000,
  });
  if (result.error || result.status !== 0) return null;
  const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(result.stdout.trim());
  if (!match) return null;
  const pgid = Number.parseInt(match[1]!, 10);
  const lstart = match[2]!.trim();
  if (!Number.isInteger(pgid) || pgid <= 0 || lstart.length === 0) return null;
  return { pgid, lstart };
}

function matchesRecordedServerProcess(
  record: RunnerServerRecord,
  platform: NodeJS.Platform,
): { readonly matches: boolean; readonly isGroupLeader: boolean } {
  if (!isProcessAlive(record.pid)) {
    return { matches: false, isGroupLeader: false };
  }
  if (platform === "win32") {
    return { matches: true, isGroupLeader: false };
  }
  if (record.lstart === null || record.pgid === null) {
    return { matches: false, isGroupLeader: false };
  }
  const current = readProcessIdentity(record.pid, platform);
  if (current === null || current.lstart !== record.lstart || current.pgid !== record.pgid) {
    return { matches: false, isGroupLeader: false };
  }
  return {
    matches: true,
    isGroupLeader: record.detached && current.pgid === record.pid,
  };
}

function listDescendantPids(rootPid: number, platform: NodeJS.Platform): Array<number> {
  if (platform === "win32") return [];
  const result = NodeChildProcess.spawnSync("ps", ["-eo", "pid=,ppid="], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (result.error || result.status !== 0) return [];
  const childrenByParent = new Map<number, Array<number>>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const ppid = Number.parseInt(match[2]!, 10);
    const list = childrenByParent.get(ppid);
    if (list) list.push(pid);
    else childrenByParent.set(ppid, [pid]);
  }
  const descendants: Array<number> = [];
  const queue: Array<number> = [rootPid];
  const visited = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childPid of childrenByParent.get(current) ?? []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

function readServerRecord(runnerDir: string): RunnerServerRecord | null {
  const filePath = NodePath.join(runnerDir, "server.json");
  if (!NodeFS.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.detached !== "boolean" ||
      typeof parsed.sha !== "string" ||
      typeof parsed.url !== "string" ||
      typeof parsed.worktreePath !== "string" ||
      typeof parsed.startedAt !== "string"
    ) {
      return null;
    }
    const pgid =
      parsed.pgid === null || parsed.pgid === undefined
        ? null
        : typeof parsed.pgid === "number" && Number.isInteger(parsed.pgid) && parsed.pgid > 0
          ? parsed.pgid
          : undefined;
    const lstart =
      parsed.lstart === null || parsed.lstart === undefined
        ? null
        : typeof parsed.lstart === "string" && parsed.lstart.trim().length > 0
          ? parsed.lstart
          : undefined;
    if (pgid === undefined || lstart === undefined) {
      return null;
    }
    return {
      pid: parsed.pid,
      pgid,
      lstart,
      detached: parsed.detached,
      sha: parsed.sha,
      url: parsed.url,
      worktreePath: parsed.worktreePath,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

function writeServerRecord(runnerDir: string, record: RunnerServerRecord): void {
  NodeFS.mkdirSync(runnerDir, { recursive: true });
  const filePath = NodePath.join(runnerDir, "server.json");
  NodeFS.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

function removeServerRecord(runnerDir: string): void {
  const filePath = NodePath.join(runnerDir, "server.json");
  try {
    NodeFS.unlinkSync(filePath);
  } catch {
    // Already removed.
  }
}

/**
 * Stops only the recorded runner PID and its process group / direct descendants.
 * Never kills processes by name or command-line pattern.
 */
async function stopRunnerServer(
  runnerDir: string,
  platform: NodeJS.Platform,
): Promise<{
  readonly stopped: boolean;
  readonly pid: number | null;
}> {
  const record = readServerRecord(runnerDir);
  if (record === null) {
    removeServerRecord(runnerDir);
    return { stopped: false, pid: null };
  }

  const identity = matchesRecordedServerProcess(record, platform);
  if (!identity.matches) {
    removeServerRecord(runnerDir);
    return { stopped: false, pid: null };
  }

  const { pid } = record;
  const canSignalGroup = identity.isGroupLeader && platform !== "win32";
  const descendants = listDescendantPids(pid, platform);
  const isStillRunning = () =>
    matchesRecordedServerProcess(record, platform).matches ||
    (canSignalGroup && isProcessGroupAlive(pid));

  const signalAll = (signal: NodeJS.Signals) => {
    if (canSignalGroup) {
      try {
        process.kill(-pid, signal);
      } catch {
        // Process group may already have exited.
      }
    }
    if (matchesRecordedServerProcess(record, platform).matches) {
      for (const childPid of descendants) {
        try {
          process.kill(childPid, signal);
        } catch {
          // Child already exited.
        }
      }
      try {
        process.kill(pid, signal);
      } catch {
        // Leader already exited.
      }
    }
  };

  signalAll("SIGTERM");
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && isStillRunning()) {
    await sleep(50);
  }
  if (isStillRunning()) {
    signalAll("SIGKILL");
    const killDeadline = Date.now() + 1_000;
    while (Date.now() < killDeadline && isStillRunning()) {
      await sleep(50);
    }
  }

  removeServerRecord(runnerDir);
  return { stopped: true, pid };
}

function shellCommandTuple(
  command: string,
  platform: NodeJS.Platform,
): readonly [string, ReadonlyArray<string>] {
  if (platform === "win32") {
    return ["cmd.exe", ["/d", "/s", "/c", command]];
  }
  return ["/bin/sh", ["-c", command]];
}

function readLogTail(logPath: string, maxChars = 2000): string {
  try {
    const raw = NodeFS.readFileSync(logPath, "utf8");
    return raw.length <= maxChars ? raw : raw.slice(raw.length - maxChars);
  } catch {
    return "";
  }
}

async function waitForDevServerReady(input: {
  readonly pid: number;
  readonly logPath: string;
  readonly config: ContainerScreenshotsConfig;
}): Promise<void> {
  const timeoutMs = input.config.readyTimeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  const readyRegex =
    input.config.readyPattern !== undefined ? new RegExp(input.config.readyPattern) : null;
  const probeUrl = input.config.readyUrl ?? (readyRegex === null ? input.config.url : undefined);
  let patternMatched = readyRegex === null;

  while (Date.now() < deadline) {
    if (!isProcessAlive(input.pid)) {
      const tail = readLogTail(input.logPath);
      throw new Error(
        `Screenshot runner dev server exited before becoming ready.${tail ? `\n${tail}` : ""}`,
      );
    }

    if (!patternMatched && readyRegex !== null) {
      const logText = readLogTail(input.logPath, 64 * 1024);
      if (readyRegex.test(logText)) {
        patternMatched = true;
      }
    }

    if (patternMatched) {
      if (probeUrl === undefined) return;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2_000);
        try {
          const response = await fetch(probeUrl, { signal: controller.signal });
          const ok =
            input.config.readyUrl !== undefined
              ? response.status >= 200 && response.status < 400
              : response.status < 500;
          if (ok) return;
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Server not accepting HTTP requests yet.
      }
    }

    await sleep(150);
  }

  const tail = readLogTail(input.logPath);
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for screenshot runner dev server at ${probeUrl ?? input.config.url}.${tail ? `\n${tail}` : ""}`,
  );
}

async function isHttpEndpointInUse(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    try {
      await fetch(url, { signal: controller.signal, redirect: "manual" });
      return true;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

async function ensureDevServerUp(input: {
  readonly runnerDir: string;
  readonly worktreePath: string;
  readonly targetSha: string;
  readonly config: ContainerScreenshotsConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  const existing = readServerRecord(input.runnerDir);
  if (
    existing !== null &&
    existing.sha === input.targetSha &&
    NodePath.resolve(existing.worktreePath) === NodePath.resolve(input.worktreePath) &&
    matchesRecordedServerProcess(existing, input.platform).matches
  ) {
    return;
  }

  if (existing !== null) {
    await stopRunnerServer(input.runnerDir, input.platform);
  }

  const preflightUrls = new Set<string>([input.config.url]);
  if (input.config.readyUrl !== undefined) {
    preflightUrls.add(input.config.readyUrl);
  }
  for (const probeUrl of preflightUrls) {
    if (await isHttpEndpointInUse(probeUrl)) {
      throw new Error(
        `Screenshot runner port is already in use at ${probeUrl}. Stop the existing server or configure a dedicated port in t3.json.`,
      );
    }
  }

  NodeFS.mkdirSync(input.runnerDir, { recursive: true });
  const logPath = NodePath.join(input.runnerDir, "server.log");
  const logFd = NodeFS.openSync(logPath, "w");
  const [executable, args] = shellCommandTuple(input.config.devCommand, input.platform);
  const detached = input.platform !== "win32";
  const mergedEnv: NodeJS.ProcessEnv = {
    ...input.env,
    ...input.config.env,
  };

  let child: NodeChildProcess.ChildProcess;
  try {
    child = NodeChildProcess.spawn(executable, [...args], {
      cwd: input.worktreePath,
      env: mergedEnv,
      stdio: ["ignore", logFd, logFd],
      detached,
    });
  } finally {
    NodeFS.closeSync(logFd);
  }

  if (child.pid === undefined) {
    throw new Error(`Failed to start screenshot runner dev command: ${input.config.devCommand}`);
  }
  child.unref();

  const identity = readProcessIdentity(child.pid, input.platform);
  writeServerRecord(input.runnerDir, {
    pid: child.pid,
    pgid: identity?.pgid ?? null,
    lstart: identity?.lstart ?? null,
    detached,
    sha: input.targetSha,
    url: input.config.url,
    worktreePath: input.worktreePath,
    startedAt: new Date().toISOString(),
  });

  try {
    await waitForDevServerReady({
      pid: child.pid,
      logPath,
      config: input.config,
    });
  } catch (error) {
    const stopped = await stopRunnerServer(input.runnerDir, input.platform);
    if (!stopped.stopped && identity === null && isProcessAlive(child.pid)) {
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    throw error;
  }
}

function findOrCreateRunnerWorktree(input: {
  readonly mainCheckout: string;
  readonly container: string | null;
  readonly insideWorkTree: boolean;
  readonly cacheDir: string;
  readonly worktreeName: string;
  readonly branchPrefixes: ReadonlyArray<string>;
  readonly targetSha: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): { readonly worktreePath: string; readonly created: boolean } {
  const listResult = runGitSync(
    input.mainCheckout,
    ["worktree", "list", "--porcelain", "-z"],
    input.env,
    input.platform,
  );
  const entries =
    listResult.code === 0
      ? parseWorktreeListPorcelain(listResult.stdout)
      : parseWorktreeListPorcelain(
          requireGitSync(
            input.mainCheckout,
            ["worktree", "list", "--porcelain"],
            input.env,
            input.platform,
          ).replaceAll("\n", "\0"),
        );

  const realMain = NodeFS.realpathSync(input.mainCheckout);
  const allowedDirNames = new Set<string>([
    input.worktreeName,
    ...input.branchPrefixes.map((prefix) => `${prefix.replace(/\//g, "-")}-${input.worktreeName}`),
  ]);
  const allowedBranches = new Set<string>([
    input.worktreeName,
    ...input.branchPrefixes.map((prefix) => `${prefix}/${input.worktreeName}`),
  ]);
  const existing = entries.find((entry) => {
    if (entry.prunable || entry.bare) return false;
    try {
      if (NodeFS.realpathSync(entry.path) === realMain) return false;
    } catch {
      return false;
    }
    return allowedDirNames.has(NodePath.basename(entry.path));
  });
  if (existing !== undefined) {
    if (existing.branch !== null && !allowedBranches.has(existing.branch)) {
      throw new Error(
        `Runner worktree ${existing.path} is checked out on branch "${existing.branch}". Refusing to detach a non-runner branch.`,
      );
    }
    return { worktreePath: NodeFS.realpathSync(existing.path), created: false };
  }

  const targetDir =
    input.container !== null && !input.insideWorkTree
      ? NodePath.join(input.container, CONTAINER_WORKTREES_FOLDER, input.worktreeName)
      : NodePath.join(input.cacheDir, "runner", input.worktreeName);
  NodeFS.mkdirSync(NodePath.dirname(targetDir), { recursive: true });
  requireGitSync(
    input.mainCheckout,
    ["worktree", "add", "--detach", targetDir, input.targetSha],
    input.env,
    input.platform,
  );
  return { worktreePath: NodeFS.realpathSync(targetDir), created: true };
}

function computeLockfilesFingerprint(
  worktreePath: string,
  lockfiles: ReadonlyArray<string>,
): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodePath.resolve(worktreePath));
  hash.update("\0");
  for (const rel of lockfiles) {
    hash.update(rel);
    hash.update("\0");
    const fullPath = NodePath.join(worktreePath, rel);
    if (NodeFS.existsSync(fullPath) && NodeFS.statSync(fullPath).isFile()) {
      hash.update("1\0");
      hash.update(NodeFS.readFileSync(fullPath));
    } else {
      hash.update("0\0");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readDepsHash(runnerDir: string): string | null {
  try {
    return NodeFS.readFileSync(NodePath.join(runnerDir, "deps-hash"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

function writeDepsHash(runnerDir: string, hash: string): void {
  NodeFS.mkdirSync(runnerDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runnerDir, "deps-hash"), `${hash}\n`, "utf8");
}

function assertCleanWorktree(
  worktreePath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  context: string,
): void {
  const status = requireGitSync(
    worktreePath,
    ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
    env,
    platform,
  );
  if (status.length > 0) {
    throw new Error(`Runner worktree ${worktreePath} ${context}:\n${status}`);
  }
}

function resolveTargetCommit(
  mainCheckout: string,
  sha: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const direct = runGitSync(
    mainCheckout,
    ["rev-parse", "--verify", `${sha}^{commit}`],
    env,
    platform,
  );
  if (direct.code === 0 && direct.stdout.trim().length > 0) {
    return direct.stdout.trim();
  }
  runGitSync(mainCheckout, ["fetch", "-q", "origin"], env, platform);
  return requireGitSync(mainCheckout, ["rev-parse", "--verify", `${sha}^{commit}`], env, platform);
}

function runShellSyncOrThrow(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  label: string,
): void {
  const [executable, args] = shellCommandTuple(command, platform);
  const result = NodeChildProcess.spawnSync(executable, [...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(`${label} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `${label} exited with code ${result.status ?? 1}${detail ? `: ${detail}` : ""}`,
    );
  }
}

export const runScreenshotsDown = Effect.fn("screenshots.runner.down")(function* (
  options: ScreenshotsRunnerDownOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = options.env ?? process.env;

  const gitCommonDir = yield* Effect.try({
    try: () => discoverGitCommonDirSync(options.cwd, env, platform),
    catch: toRunnerError,
  });
  const repo = yield* readScreenshotsConfigForRepo(fileSystem, path, {
    gitCommonDir,
    stateDir: options.stateDir,
  });
  if (repo === null) {
    return yield* new ScreenshotsRunnerError({ detail: "Bare repositories are not supported." });
  }
  const runnerDir = path.join(repo.cacheDir, "runner");
  const result = yield* Effect.tryPromise({
    try: () => stopRunnerServer(runnerDir, platform),
    catch: toRunnerError,
  });
  return {
    cacheDir: repo.cacheDir,
    stopped: result.stopped,
    pid: result.pid,
  } satisfies ScreenshotsRunnerDownResult;
});

export const runScreenshotsCapture = Effect.fn("screenshots.runner.capture")(function* (
  options: ScreenshotsRunnerCaptureOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const env = options.env ?? process.env;

  const gitCommonDir = yield* Effect.try({
    try: () => discoverGitCommonDirSync(options.cwd, env, platform),
    catch: toRunnerError,
  });
  const repo = yield* readScreenshotsConfigForRepo(fileSystem, path, {
    gitCommonDir,
    stateDir: options.stateDir,
  });
  if (repo === null) {
    return yield* new ScreenshotsRunnerError({ detail: "Bare repositories are not supported." });
  }
  if (repo.refusedInsideWorkTree) {
    return yield* new ScreenshotsRunnerError({
      detail:
        "Refusing to read t3.json inside a Git work tree. Place screenshot configuration in <container>/t3.json outside the repository.",
    });
  }
  if (repo.config === null) {
    return yield* new ScreenshotsRunnerError({
      detail:
        repo.configPath !== null
          ? `No valid "screenshots" configuration found in ${repo.configPath}.`
          : 'No container t3.json with a "screenshots" configuration is available for this repository.',
    });
  }

  const config = repo.config;
  const runnerDir = path.join(repo.cacheDir, "runner");
  const worktreeName = config.worktreeName ?? DEFAULT_SCREENSHOTS_WORKTREE_NAME;

  return yield* Effect.tryPromise({
    try: async () => {
      const targetSha = resolveTargetCommit(repo.state.mainCheckout, options.sha, env, platform);
      const { worktreePath, created } = findOrCreateRunnerWorktree({
        mainCheckout: repo.state.mainCheckout,
        container: repo.state.container,
        insideWorkTree: repo.state.insideWorkTree,
        cacheDir: repo.cacheDir,
        worktreeName,
        branchPrefixes: worktreeBranchPrefixes(repo.state.layout),
        targetSha,
        env,
        platform,
      });

      assertCleanWorktree(worktreePath, env, platform, "has local changes before capture");

      const oldHead = requireGitSync(worktreePath, ["rev-parse", "HEAD"], env, platform);
      const isOnBranch =
        runGitSync(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], env, platform).code === 0;
      const lockfiles = config.lockfiles ?? DEFAULT_SCREENSHOTS_LOCKFILES;
      const lockfilesChanged =
        oldHead !== targetSha &&
        runGitSync(
          worktreePath,
          ["diff", "--quiet", oldHead, targetSha, "--", ...lockfiles],
          env,
          platform,
        ).code === 1;

      if (oldHead !== targetSha || isOnBranch) {
        await stopRunnerServer(runnerDir, platform);
        requireGitSync(worktreePath, ["switch", "-q", "--detach", targetSha], env, platform);
      }

      if (config.installCommand !== undefined) {
        const depsHash = computeLockfilesFingerprint(worktreePath, lockfiles);
        if (created || lockfilesChanged || readDepsHash(runnerDir) !== depsHash) {
          await stopRunnerServer(runnerDir, platform);
          runShellSyncOrThrow(
            config.installCommand,
            worktreePath,
            { ...env, ...config.env },
            platform,
            "Screenshot runner installCommand",
          );
          writeDepsHash(runnerDir, depsHash);
        }
      }

      // Start or reuse dev server OUTSIDE the heavy queue lock.
      await ensureDevServerUp({
        runnerDir,
        worktreePath,
        targetSha,
        config,
        env,
        platform,
      });

      const headBeforeCapture = requireGitSync(worktreePath, ["rev-parse", "HEAD"], env, platform);
      if (headBeforeCapture !== targetSha) {
        throw new Error(
          `Runner worktree HEAD changed before capture (expected ${targetSha}, found ${headBeforeCapture}).`,
        );
      }
      assertCleanWorktree(worktreePath, env, platform, "has local changes before capture");

      const outDir = NodePath.resolve(options.outDir);
      NodeFS.mkdirSync(outDir, { recursive: true });

      let screens: ReadonlyArray<CapturedScreenResult> = [];
      let waitedMs = 0;

      // Acquire the heavy queue lock ONLY for this single capture pass, releasing immediately after.
      if (options.capturePassOverride !== undefined) {
        const locked = await withHeavyQueueLock(
          {
            stateDir: options.stateDir,
            lockPath: options.lockPath,
            holderPath: options.holderPath,
            env,
            platform,
            command: ["t3", "screenshots", "capture", "--sha", targetSha.slice(0, 7)],
            cwd: worktreePath,
            source: "t3-cli",
            foreground: true,
          },
          () =>
            options.capturePassOverride!({
              sha: targetSha,
              outDir,
              worktreePath,
              config,
              screens: options.screens,
            }),
        );
        screens = locked.value;
        waitedMs = locked.waitedMs;
      } else if (config.captureCommand !== undefined) {
        const [shellBin, shellArgs] = shellCommandTuple(config.captureCommand, platform);
        const captureEnv: NodeJS.ProcessEnv = {
          ...env,
          ...config.env,
          T3_SHOTS_URL: config.url,
          T3_SHOTS_OUT: outDir,
          T3_SHOTS_SHA: targetSha,
          ...(options.screens && options.screens.length > 0
            ? { T3_SHOTS_SCREENS: options.screens.join(",") }
            : {}),
        };
        const result = await runHeavyJob({
          stateDir: options.stateDir,
          lockPath: options.lockPath,
          holderPath: options.holderPath,
          env: captureEnv,
          platform,
          command: [shellBin, ...shellArgs],
          cwd: worktreePath,
          source: "t3-cli",
          foreground: true,
          stdio: "pipe",
        });
        waitedMs = result.waitedMs;
        if (result.stdout.trim().length > 0) {
          for (const line of result.stdout.trimEnd().split(/\r?\n/)) {
            options.onLine?.(line);
          }
        }
        if (result.exitCode !== 0) {
          const detail = result.stderr.trim() || result.stdout.trim();
          throw new Error(
            `Screenshot captureCommand exited with code ${result.exitCode}${detail ? `: ${detail}` : ""}`,
          );
        }
      } else {
        const locked = await withHeavyQueueLock(
          {
            stateDir: options.stateDir,
            lockPath: options.lockPath,
            holderPath: options.holderPath,
            env,
            platform,
            command: ["t3", "screenshots", "capture", "--sha", targetSha.slice(0, 7)],
            cwd: worktreePath,
            source: "t3-cli",
            foreground: true,
          },
          () =>
            captureScreensWithPlaywright({
              baseUrl: config.url,
              outDir,
              screens: config.screens ?? [],
              onlyScreens: options.screens,
              chromeExecutable: config.chromeExecutable,
              baseDir: options.baseDir,
              platform,
              architecture,
              onLine: options.onLine,
            }),
        );
        screens = locked.value;
        waitedMs = locked.waitedMs;
      }

      const headAfterCapture = requireGitSync(worktreePath, ["rev-parse", "HEAD"], env, platform);
      if (headAfterCapture !== targetSha) {
        throw new Error(
          `Runner worktree HEAD moved during capture (expected ${targetSha}, found ${headAfterCapture}).`,
        );
      }
      assertCleanWorktree(worktreePath, env, platform, "changed during capture");

      return {
        sha: targetSha,
        outDir,
        cacheDir: repo.cacheDir,
        worktreePath,
        waitedMs,
        screens,
      } satisfies ScreenshotsRunnerCaptureResult;
    },
    catch: toRunnerError,
  });
});
