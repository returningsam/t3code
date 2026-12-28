// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-timers effecttsgo/global-date effecttsgo/global-fetch -- Manages runner worktree, dev server PID lifecycle, HTTP readiness probes, and per-pass heavy queue locking.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  ContainerScreenshotScreen,
  ContainerScreenshotsConfig,
} from "@t3tools/contracts/containerLayout";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { runHeavyJob, withHeavyQueueLock } from "../heavyQueue/heavyQueueCore.ts";
import {
  CONTAINER_MAIN_FOLDER,
  CONTAINER_WORKTREES_FOLDER,
  isWritableContainerFile,
  parseWorktreeListPorcelain,
  updateContainerFile,
  worktreeBranchPrefixes,
} from "../vcs/containerLayout.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { captureScreensWithPlaywright, type CapturedScreenResult } from "./browserCapture.ts";
import {
  DEFAULT_SCREENSHOTS_LOCKFILES,
  DEFAULT_SCREENSHOTS_WORKTREE_NAME,
  migrateLegacyScreenshotsCaches,
  MIGRATED_WT_RUNNER_DIR,
  readScreenshotsConfigFile,
  readScreenshotsConfigForRepo,
  type ScreenshotsCacheMigration,
  type ScreenshotsConfigReadResult,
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
  /** Hash of the spec the server started from; null in records from before it was kept. */
  readonly fingerprint: string | null;
}

/** `devCommand` or one entry of `servers`, resolved against the runner worktree. */
interface RunnerServerSpec {
  readonly label: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly url: string | null;
  readonly readyPattern: string | undefined;
  readonly readyUrl: string | undefined;
  readonly rebuildPattern: string | undefined;
  readonly watchPaths: ReadonlyArray<string> | undefined;
  readonly restartOnCommit: boolean;
  readonly recordPath: string;
  readonly logPath: string;
}

const SERVER_RECORD_FILE = /^server(?:-[A-Za-z0-9][A-Za-z0-9._-]*)?\.json$/;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
// No rebuild line to wait for, so give file watchers a moment to see the checkout change.
const REBUILD_SETTLE_MS = 2_000;

interface ProcessIdentity {
  readonly pgid: number;
  readonly lstart: string;
}

export interface ScreenshotsRunnerCaptureOptions {
  readonly sha: string;
  readonly outDir: string;
  readonly screens?: ReadonlyArray<string> | undefined;
  /** Screens for this pass only, replacing configured screens of the same name. */
  readonly extraScreens?: ReadonlyArray<ContainerScreenshotScreen> | undefined;
  /** The file `extraScreens` came from, handed to a custom `captureCommand`. */
  readonly screensFile?: string | undefined;
  /** Query parameters added to every page in the pass, such as a colorway or a role. */
  readonly flags?: Readonly<Record<string, string>> | undefined;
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
        readonly flags: Readonly<Record<string, string>>;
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
  readonly pids: ReadonlyArray<number>;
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

function readServerRecord(filePath: string): RunnerServerRecord | null {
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
      fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : null,
    };
  } catch {
    return null;
  }
}

function writeServerRecord(filePath: string, record: RunnerServerRecord): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

function removeServerRecord(filePath: string): void {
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
  recordPath: string,
  platform: NodeJS.Platform,
): Promise<{
  readonly stopped: boolean;
  readonly pid: number | null;
}> {
  const record = readServerRecord(recordPath);
  if (record === null) {
    removeServerRecord(recordPath);
    return { stopped: false, pid: null };
  }

  const identity = matchesRecordedServerProcess(record, platform);
  if (!identity.matches) {
    removeServerRecord(recordPath);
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

  removeServerRecord(recordPath);
  return { stopped: true, pid };
}

/** Stops every server recorded in `runnerDir`, including ones no longer in the config. */
async function stopAllRunnerServers(
  runnerDir: string,
  platform: NodeJS.Platform,
): Promise<ReadonlyArray<number>> {
  let names: ReadonlyArray<string>;
  try {
    names = NodeFS.readdirSync(runnerDir);
  } catch {
    return [];
  }
  const pids: Array<number> = [];
  for (const name of names.filter((entry) => SERVER_RECORD_FILE.test(entry)).toSorted()) {
    const result = await stopRunnerServer(NodePath.join(runnerDir, name), platform);
    if (result.stopped && result.pid !== null) pids.push(result.pid);
  }
  return pids;
}

function resolveServerSpecs(
  config: ContainerScreenshotsConfig,
  worktreePath: string,
  runnerDir: string,
): ReadonlyArray<RunnerServerSpec> {
  // Extra servers start first, since the app's readiness check may go through them.
  const specs: Array<RunnerServerSpec> = [];
  const seen = new Set<string>();
  for (const server of config.servers ?? []) {
    if (seen.has(server.name)) {
      throw new Error(`Screenshot servers list names "${server.name}" more than once.`);
    }
    seen.add(server.name);
    const cwd = NodePath.resolve(worktreePath, server.cwd ?? ".");
    const relative = NodePath.relative(worktreePath, cwd);
    if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
      throw new Error(
        `Screenshot server "${server.name}" has cwd "${server.cwd}" outside the runner worktree.`,
      );
    }
    specs.push({
      label: `servers.${server.name}`,
      command: server.command,
      cwd,
      env: { ...config.env, ...server.env },
      url: null,
      readyPattern: server.readyPattern,
      readyUrl: server.readyUrl,
      rebuildPattern: server.rebuildPattern,
      watchPaths: server.watchPaths,
      restartOnCommit: server.restartOnCommit ?? false,
      recordPath: NodePath.join(runnerDir, `server-${server.name}.json`),
      logPath: NodePath.join(runnerDir, `server-${server.name}.log`),
    });
  }
  specs.push({
    label: "devCommand",
    command: config.devCommand,
    cwd: worktreePath,
    env: config.env ?? {},
    url: config.url,
    readyPattern: config.readyPattern,
    readyUrl: config.readyUrl,
    rebuildPattern: config.rebuildPattern,
    watchPaths: config.watchPaths,
    restartOnCommit: config.restartOnCommit ?? false,
    recordPath: NodePath.join(runnerDir, "server.json"),
    logPath: NodePath.join(runnerDir, "server.log"),
  });
  return specs;
}

function serverFingerprint(spec: RunnerServerSpec): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        spec.command,
        spec.cwd,
        Object.entries(spec.env).toSorted(([left], [right]) => left.localeCompare(right)),
        spec.url,
        spec.readyUrl ?? null,
        spec.readyPattern ?? null,
      ]),
    )
    .digest("hex");
}

/** Stops recorded servers the config no longer lists, so a renamed one can't hold its port. */
async function stopUnlistedRunnerServers(
  runnerDir: string,
  specs: ReadonlyArray<RunnerServerSpec>,
  platform: NodeJS.Platform,
): Promise<void> {
  let names: ReadonlyArray<string>;
  try {
    names = NodeFS.readdirSync(runnerDir);
  } catch {
    return;
  }
  const listed = new Set(specs.map((spec) => NodePath.basename(spec.recordPath)));
  for (const name of names) {
    if (SERVER_RECORD_FILE.test(name) && !listed.has(name)) {
      await stopRunnerServer(NodePath.join(runnerDir, name), platform);
    }
  }
}

function readLogSize(logPath: string): number {
  try {
    return NodeFS.statSync(logPath).size;
  } catch {
    return 0;
  }
}

function readLogSince(logPath: string, offset: number): string {
  try {
    const fd = NodeFS.openSync(logPath, "r");
    try {
      const size = NodeFS.fstatSync(fd).size;
      if (size <= offset) return "";
      const buffer = Buffer.alloc(size - offset);
      NodeFS.readSync(fd, buffer, 0, buffer.length, offset);
      return buffer.toString("utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return "";
  }
}

async function probeUrl(url: string, strict: boolean): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      return strict ? response.status >= 200 && response.status < 400 : response.status < 500;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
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
  readonly spec: RunnerServerSpec;
  readonly timeoutMs: number;
}): Promise<void> {
  const { spec, timeoutMs } = input;
  const deadline = Date.now() + timeoutMs;
  const readyRegex = spec.readyPattern !== undefined ? new RegExp(spec.readyPattern) : null;
  const probe = spec.readyUrl ?? (readyRegex === null ? spec.url : null) ?? undefined;
  let patternMatched = readyRegex === null;

  while (Date.now() < deadline) {
    if (!isProcessAlive(input.pid)) {
      const tail = readLogTail(spec.logPath);
      throw new Error(
        `Screenshot runner ${spec.label} exited before becoming ready.${tail ? `\n${tail}` : ""}`,
      );
    }

    if (!patternMatched && readyRegex !== null) {
      const logText = readLogTail(spec.logPath, 64 * 1024);
      if (readyRegex.test(logText)) {
        patternMatched = true;
      }
    }

    if (patternMatched) {
      if (probe === undefined) return;
      if (await probeUrl(probe, spec.readyUrl !== undefined)) return;
    }

    await sleep(150);
  }

  const tail = readLogTail(spec.logPath);
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for screenshot runner ${spec.label} at ${probe ?? spec.readyPattern ?? spec.command}.${tail ? `\n${tail}` : ""}`,
  );
}

/**
 * Waits for a running server to pick up a checkout change: a new `rebuildPattern` line after
 * `logOffset`, or a short settle without one, then its URL answering again.
 */
async function waitForDevServerRebuild(input: {
  readonly pid: number;
  readonly spec: RunnerServerSpec;
  readonly logOffset: number;
  readonly timeoutMs: number;
}): Promise<void> {
  const { spec, timeoutMs } = input;
  const deadline = Date.now() + timeoutMs;
  if (spec.rebuildPattern === undefined) {
    await sleep(REBUILD_SETTLE_MS);
  } else {
    const rebuildRegex = new RegExp(spec.rebuildPattern);
    while (!rebuildRegex.test(readLogSince(spec.logPath, input.logOffset))) {
      if (!isProcessAlive(input.pid)) {
        const tail = readLogTail(spec.logPath);
        throw new Error(
          `Screenshot runner ${spec.label} exited while rebuilding.${tail ? `\n${tail}` : ""}`,
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Screenshot runner ${spec.label} printed no new line matching rebuildPattern within ${timeoutMs}ms after the checkout changed. If this change does not touch what it builds, set watchPaths. See ${spec.logPath}.`,
        );
      }
      await sleep(250);
    }
  }
  const probe = spec.readyUrl ?? spec.url ?? undefined;
  if (probe === undefined) return;
  while (!(await probeUrl(probe, spec.readyUrl !== undefined))) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Screenshot runner ${spec.label} stopped answering at ${probe} after the checkout changed.`,
      );
    }
    await sleep(150);
  }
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

/** The recorded server for `spec`, if it is alive and was started from this worktree and spec. */
function findReusableServer(
  spec: RunnerServerSpec,
  worktreePath: string,
  platform: NodeJS.Platform,
): RunnerServerRecord | null {
  const existing = readServerRecord(spec.recordPath);
  if (
    existing !== null &&
    existing.fingerprint === serverFingerprint(spec) &&
    NodePath.resolve(existing.worktreePath) === NodePath.resolve(worktreePath) &&
    matchesRecordedServerProcess(existing, platform).matches
  ) {
    return existing;
  }
  return null;
}

async function startDevServer(input: {
  readonly spec: RunnerServerSpec;
  readonly worktreePath: string;
  readonly targetSha: string;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  const { spec } = input;
  await stopRunnerServer(spec.recordPath, input.platform);

  const preflightUrls = new Set<string>();
  if (spec.url !== null) preflightUrls.add(spec.url);
  if (spec.readyUrl !== undefined) preflightUrls.add(spec.readyUrl);
  for (const url of preflightUrls) {
    if (await isHttpEndpointInUse(url)) {
      throw new Error(
        `Screenshot runner port is already in use at ${url}. Stop the existing server or configure a dedicated port in t3.json.`,
      );
    }
  }

  NodeFS.mkdirSync(NodePath.dirname(spec.logPath), { recursive: true });
  const logFd = NodeFS.openSync(spec.logPath, "w");
  const [executable, args] = shellCommandTuple(spec.command, input.platform);
  const detached = input.platform !== "win32";

  let child: NodeChildProcess.ChildProcess;
  try {
    child = NodeChildProcess.spawn(executable, [...args], {
      cwd: spec.cwd,
      env: { ...input.env, ...spec.env },
      stdio: ["ignore", logFd, logFd],
      detached,
    });
  } finally {
    NodeFS.closeSync(logFd);
  }

  if (child.pid === undefined) {
    throw new Error(`Failed to start screenshot runner ${spec.label}: ${spec.command}`);
  }
  child.unref();

  const identity = readProcessIdentity(child.pid, input.platform);
  writeServerRecord(spec.recordPath, {
    pid: child.pid,
    pgid: identity?.pgid ?? null,
    lstart: identity?.lstart ?? null,
    detached,
    sha: input.targetSha,
    url: spec.url ?? spec.readyUrl ?? "",
    worktreePath: input.worktreePath,
    startedAt: new Date().toISOString(),
    fingerprint: serverFingerprint(spec),
  });

  try {
    await waitForDevServerReady({ pid: child.pid, spec, timeoutMs: input.timeoutMs });
  } catch (error) {
    const stopped = await stopRunnerServer(spec.recordPath, input.platform);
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

async function runInstallCommand(input: {
  readonly command: string;
  readonly worktreePath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly stateDir: string;
  readonly lockPath: string | undefined;
  readonly holderPath: string | undefined;
}): Promise<void> {
  const [shellBin, shellArgs] = shellCommandTuple(input.command, input.platform);
  const result = await runHeavyJob({
    stateDir: input.stateDir,
    lockPath: input.lockPath,
    holderPath: input.holderPath,
    env: input.env,
    platform: input.platform,
    command: [shellBin, ...shellArgs],
    cwd: input.worktreePath,
    source: "t3-cli",
    stdio: "pipe",
  });
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(
      `Screenshot runner installCommand exited with code ${result.exitCode}${detail ? `: ${detail}` : ""}`,
    );
  }
}

function describeMigrations(
  migrations: ReadonlyArray<ScreenshotsCacheMigration>,
): ReadonlyArray<string> {
  return migrations.map((migration) => {
    if (migration.livePids.length > 0) {
      return `left ${migration.from} in place: its wt dev servers still run (pid ${migration.livePids.join(", ")})`;
    }
    const kept =
      migration.kept.length > 0
        ? `; left ${migration.kept.join(", ")} in place because ${migration.to} already has them`
        : "";
    return `moved ${migration.moved.length} item(s) from ${migration.from} to ${migration.to}${kept}`;
  });
}

function migrateCachesForRepo(
  repo: ScreenshotsConfigReadResult,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<ScreenshotsCacheMigration> {
  if (repo.state.container === null || repo.state.insideWorkTree) return [];
  return migrateLegacyScreenshotsCaches({
    container: repo.state.container,
    legacyName: repo.state.legacy?.name ?? null,
    homeDir: env.HOME?.trim() || NodeOS.homedir(),
    wtShotsDir: env.WT_SHOTS_DIR,
  });
}

const readRepoForRunner = Effect.fn("screenshots.runner.readRepo")(function* (options: {
  readonly cwd: string;
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const gitCommonDir = yield* Effect.try({
    try: () => discoverGitCommonDirSync(options.cwd, options.env, platform),
    catch: toRunnerError,
  });
  const repo = yield* readScreenshotsConfigForRepo(fileSystem, path, {
    gitCommonDir,
    stateDir: options.stateDir,
  });
  if (repo === null) {
    return yield* new ScreenshotsRunnerError({ detail: "Bare repositories are not supported." });
  }
  return repo;
});

export const runScreenshotsDown = Effect.fn("screenshots.runner.down")(function* (
  options: ScreenshotsRunnerDownOptions,
) {
  const platform = yield* HostProcess.Platform;
  const env = options.env ?? process.env;
  const repo = yield* readRepoForRunner({ cwd: options.cwd, stateDir: options.stateDir, env });
  const pids = yield* Effect.tryPromise({
    try: () => stopAllRunnerServers(NodePath.join(repo.cacheDir, "runner"), platform),
    catch: toRunnerError,
  });
  return {
    cacheDir: repo.cacheDir,
    stopped: pids.length > 0,
    pid: pids[0] ?? null,
    pids,
  } satisfies ScreenshotsRunnerDownResult;
});

export interface ScreenshotsSetupOptions {
  readonly stateDir: string;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** A JSON file holding the `screenshots` block to write. Without it, only reports and migrates. */
  readonly configFile?: string | undefined;
}

export interface ScreenshotsSetupResult {
  readonly configPath: string;
  readonly cacheDir: string;
  readonly configured: boolean;
  readonly wrote: boolean;
  readonly lines: ReadonlyArray<string>;
}

/**
 * Moves legacy wt caches into `<container>/.t3-shots` and, given a config file, writes its
 * `screenshots` block into `<container>/t3.json`. Never writes inside a Git work tree.
 */
export const runScreenshotsSetup = Effect.fn("screenshots.runner.setup")(function* (
  options: ScreenshotsSetupOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = options.env ?? process.env;
  const repo = yield* readRepoForRunner({ cwd: options.cwd, stateDir: options.stateDir, env });
  const container = repo.state.container;
  const containerFile = repo.state.file;
  if (container === null || repo.state.insideWorkTree || containerFile === null) {
    return yield* new ScreenshotsRunnerError({
      detail:
        "Screenshots setup needs a container layout: the main checkout in a folder named main, inside a container folder that is not itself in a Git work tree. It never writes t3.json inside the repository.",
    });
  }
  const configPath = path.join(container, T3_PROJECT_FILE_NAME);
  const lines: Array<string> = [];

  const migrations = yield* Effect.try({
    try: () => migrateCachesForRepo(repo, env),
    catch: toRunnerError,
  });
  lines.push(...describeMigrations(migrations));

  let wrote = false;
  let configured = repo.config !== null;
  let ignoredKeys = repo.ignoredKeys;
  if (options.configFile !== undefined) {
    const configFile = options.configFile;
    const block = yield* Effect.try({
      try: () => readScreenshotsConfigFile(configFile),
      catch: toRunnerError,
    });
    if (!isWritableContainerFile(containerFile)) {
      return yield* new ScreenshotsRunnerError({
        detail: `${configPath} can't be saved (${containerFile.status}). Fix it by hand, then run setup again.`,
      });
    }
    wrote = yield* updateContainerFile(fileSystem, path, container, (file) => ({
      ...file.json,
      screenshots: block.raw,
    })).pipe(Effect.mapError(toRunnerError));
    configured = true;
    ignoredKeys = [];
    lines.push(wrote ? `wrote screenshots config to ${configPath}` : `${configPath} unchanged`);
  } else {
    lines.push(
      configured
        ? `screenshots config: ${configPath}`
        : `no screenshots config in ${configPath}; write one with t3 screenshots setup <file>`,
    );
  }
  if (ignoredKeys.length > 0) {
    lines.push(
      `t3.json screenshots keys ignored (unknown or wrong type): ${ignoredKeys.join(", ")}`,
    );
  }
  lines.push(`cache: ${repo.cacheDir}`);
  const wtRunner = path.join(repo.cacheDir, MIGRATED_WT_RUNNER_DIR);
  if (NodeFS.existsSync(wtRunner)) {
    lines.push(`wt runner scripts: ${wtRunner}`);
  }
  return {
    configPath,
    cacheDir: repo.cacheDir,
    configured,
    wrote,
    lines,
  } satisfies ScreenshotsSetupResult;
});

function encodeCaptureFlags(flags: Readonly<Record<string, string>>): string {
  return JSON.stringify(flags);
}

function mergeScreens(
  configured: ReadonlyArray<ContainerScreenshotScreen>,
  extra: ReadonlyArray<ContainerScreenshotScreen>,
): ReadonlyArray<ContainerScreenshotScreen> {
  const extraNames = new Set(extra.map((screen) => screen.name));
  return [...configured.filter((screen) => !extraNames.has(screen.name)), ...extra];
}

export const runScreenshotsCapture = Effect.fn("screenshots.runner.capture")(function* (
  options: ScreenshotsRunnerCaptureOptions,
) {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const env = options.env ?? process.env;

  const repo = yield* readRepoForRunner({ cwd: options.cwd, stateDir: options.stateDir, env });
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
          ? `No valid "screenshots" configuration found in ${repo.configPath}. Write one with t3 screenshots setup <file>.`
          : 'No container t3.json with a "screenshots" configuration is available for this repository.',
    });
  }
  // A dropped step list or server would capture the wrong state or miss a server without failing.
  const blockingKeys = repo.ignoredKeys.filter((key) => /(^|\.)(steps|servers)\b/.test(key));
  if (blockingKeys.length > 0) {
    return yield* new ScreenshotsRunnerError({
      detail: `${repo.configPath ?? "t3.json"} has screenshots keys that are unknown or have the wrong type: ${blockingKeys.join(", ")}. Fix the block and run t3 screenshots setup <file>.`,
    });
  }
  if (repo.ignoredKeys.length > 0) {
    options.onLine?.(
      `t3.json screenshots keys ignored (unknown or wrong type): ${repo.ignoredKeys.join(", ")}`,
    );
  }

  const config = repo.config;
  const runnerDir = NodePath.join(repo.cacheDir, "runner");
  const worktreeName = config.worktreeName ?? DEFAULT_SCREENSHOTS_WORKTREE_NAME;
  const timeoutMs = config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const flags = options.flags ?? {};
  const screens = mergeScreens(config.screens ?? [], options.extraScreens ?? []);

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
      const servers = resolveServerSpecs(config, worktreePath, runnerDir);

      const oldHead = requireGitSync(worktreePath, ["rev-parse", "HEAD"], env, platform);
      const isOnBranch =
        runGitSync(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], env, platform).code === 0;
      const headChanged = oldHead !== targetSha;
      const changedSince = (paths: ReadonlyArray<string>) =>
        runGitSync(
          worktreePath,
          ["diff", "--quiet", oldHead, targetSha, "--", ...paths],
          env,
          platform,
        ).code === 1;
      const lockfiles = config.lockfiles ?? DEFAULT_SCREENSHOTS_LOCKFILES;
      const lockfilesChanged = headChanged && changedSince(lockfiles);
      const logOffsets = new Map(servers.map((spec) => [spec.label, readLogSize(spec.logPath)]));

      if (headChanged || isOnBranch) {
        requireGitSync(worktreePath, ["switch", "-q", "--detach", targetSha], env, platform);
      }

      // Only changed dependencies restart the servers. Source changes rebuild in place.
      const depsHash =
        config.installCommand !== undefined
          ? computeLockfilesFingerprint(worktreePath, lockfiles)
          : null;
      const needsInstall =
        depsHash !== null && (created || lockfilesChanged || readDepsHash(runnerDir) !== depsHash);
      if (created || lockfilesChanged || needsInstall) {
        await stopAllRunnerServers(runnerDir, platform);
      } else {
        await stopUnlistedRunnerServers(runnerDir, servers, platform);
      }
      if (needsInstall && config.installCommand !== undefined && depsHash !== null) {
        await runInstallCommand({
          command: config.installCommand,
          worktreePath,
          env: { ...env, ...config.env },
          platform,
          stateDir: options.stateDir,
          lockPath: options.lockPath,
          holderPath: options.holderPath,
        });
        writeDepsHash(runnerDir, depsHash);
      }

      for (const spec of servers) {
        if (headChanged && spec.restartOnCommit) {
          await stopRunnerServer(spec.recordPath, platform);
        }
        const running = findReusableServer(spec, worktreePath, platform);
        if (running === null) {
          await startDevServer({ spec, worktreePath, targetSha, timeoutMs, env, platform });
          continue;
        }
        if (headChanged && (spec.watchPaths === undefined || changedSince(spec.watchPaths))) {
          await waitForDevServerRebuild({
            pid: running.pid,
            spec,
            logOffset: logOffsets.get(spec.label) ?? 0,
            timeoutMs,
          });
        }
      }

      const headBeforeCapture = requireGitSync(worktreePath, ["rev-parse", "HEAD"], env, platform);
      if (headBeforeCapture !== targetSha) {
        throw new Error(
          `Runner worktree HEAD changed before capture (expected ${targetSha}, found ${headBeforeCapture}).`,
        );
      }
      assertCleanWorktree(worktreePath, env, platform, "has local changes before capture");

      const outDir = NodePath.resolve(options.outDir);
      NodeFS.mkdirSync(outDir, { recursive: true });

      let captured: ReadonlyArray<CapturedScreenResult> = [];
      let waitedMs = 0;
      const lockOptions = {
        stateDir: options.stateDir,
        lockPath: options.lockPath,
        holderPath: options.holderPath,
        env,
        platform,
        command: ["t3", "screenshots", "capture", "--sha", targetSha.slice(0, 7)],
        cwd: worktreePath,
        source: "t3-cli",
        foreground: true,
      } as const;

      // Acquire the heavy queue lock ONLY for this single capture pass, releasing immediately after.
      if (options.capturePassOverride !== undefined) {
        const capturePass = options.capturePassOverride;
        const locked = await withHeavyQueueLock(lockOptions, () =>
          capturePass({
            sha: targetSha,
            outDir,
            worktreePath,
            config,
            screens: options.screens,
            flags,
          }),
        );
        captured = locked.value;
        waitedMs = locked.waitedMs;
      } else if (config.captureCommand !== undefined) {
        const [shellBin, shellArgs] = shellCommandTuple(config.captureCommand, platform);
        const captureEnv: NodeJS.ProcessEnv = {
          ...env,
          ...config.env,
          T3_SHOTS_URL: config.url,
          T3_SHOTS_OUT: outDir,
          T3_SHOTS_SHA: targetSha,
          T3_SHOTS_FLAGS: encodeCaptureFlags(flags),
          ...(options.screens && options.screens.length > 0
            ? { T3_SHOTS_SCREENS: options.screens.join(",") }
            : {}),
          ...(options.screensFile !== undefined
            ? { T3_SHOTS_SCREENS_FILE: NodePath.resolve(options.screensFile) }
            : {}),
        };
        const result = await runHeavyJob({
          ...lockOptions,
          env: captureEnv,
          command: [shellBin, ...shellArgs],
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
        const locked = await withHeavyQueueLock(lockOptions, () =>
          captureScreensWithPlaywright({
            baseUrl: config.url,
            outDir,
            screens,
            onlyScreens: options.screens,
            flags,
            chromeExecutable: config.chromeExecutable,
            baseDir: options.baseDir,
            platform,
            architecture,
            onLine: options.onLine,
          }),
        );
        captured = locked.value;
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
        screens: captured,
      } satisfies ScreenshotsRunnerCaptureResult;
    },
    catch: toRunnerError,
  });
});
