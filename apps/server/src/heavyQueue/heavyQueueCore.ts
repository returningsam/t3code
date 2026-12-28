// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-timers effecttsgo/global-date -- Low-level lockf/flock process-group execution, symlink lstat checks, and offline CLI lock probing.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  HeavyQueueHolder,
  HeavyQueueJobSource,
  HeavyQueueRunResult,
  HeavyQueueStatus,
  HeavyQueueWaiter,
} from "@t3tools/contracts/heavyQueue";

const DEFAULT_HEAVY_LOCK_PATH = "/tmp/heavy-jobs.lock";
const DEFAULT_HEAVY_HOLDER_PATH = "/tmp/heavy-jobs.holder";
export const HEAVY_LOCK_PATH_ENV = "T3CODE_HEAVY_LOCK_PATH";
export const HEAVY_HOLDER_PATH_ENV = "T3CODE_HEAVY_HOLDER_PATH";
export const HEAVY_JOBS_LOCKED_ENV = "HEAVY_JOBS_LOCKED";

const LOCK_BUSY_EXIT_CODE = 75;
const TIMEOUT_EXIT_CODE = 124;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_COMMAND_LINE_CHARS = 120;

interface HeavyQueuePaths {
  readonly lockPath: string;
  readonly holderPath: string;
  readonly queueDir: string;
  readonly holderJsonPath: string;
  readonly waitersDir: string;
}

export interface HeavyQueuePathOptions {
  readonly stateDir: string;
  readonly lockPath?: string | undefined;
  readonly holderPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform: NodeJS.Platform;
}

interface LockTool {
  readonly kind: "lockf" | "flock";
  readonly command: string;
  readonly tryArgs: (lockPath: string) => ReadonlyArray<string>;
  readonly blockArgs: (lockPath: string) => ReadonlyArray<string>;
}

interface RichHolderRecord {
  readonly id: string;
  readonly pid: number;
  readonly who: string;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly source: HeavyQueueJobSource;
  readonly startedAt: string;
  readonly foreground: boolean;
}

// Inner script runs directly under lockf/flock so its PID ($$) has lockf/flock as its parent,
// letting `ps` parent checks validate /tmp/heavy-jobs.holder.
const INNER_LOCK_SCRIPT = [
  'printf \'%s\\n\' "$$" > "$_T3_HEAVY_PID_FILE" 2>/dev/null || true',
  ': > "$_T3_HEAVY_MARK" 2>/dev/null || true',
  'if [ -n "${_T3_HEAVY_WAITER:-}" ]; then rm -f "$_T3_HEAVY_WAITER" 2>/dev/null || true; fi',
  'if [ -n "${_T3_HEAVY_HOLDER_JSON:-}" ] && [ -n "${_T3_HEAVY_META_PREFIX:-}" ]; then',
  '  _t3_started=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || true)',
  '  _t3_tmp="${_T3_HEAVY_HOLDER_JSON}.tmp.$$"',
  '  printf \'%s,"pid":%s,"startedAt":"%s"}\\n\' "$_T3_HEAVY_META_PREFIX" "$$" "$_t3_started" > "$_t3_tmp" 2>/dev/null && mv -f "$_t3_tmp" "$_T3_HEAVY_HOLDER_JSON" 2>/dev/null || rm -f "$_t3_tmp" 2>/dev/null || true',
  "fi",
  'if [ -n "${_T3_HEAVY_HOLDER_PATH:-}" ] && [ ! -L "$_T3_HEAVY_HOLDER_PATH" ]; then',
  '  _t3_htmp=$(mktemp "${_T3_HEAVY_HOLDER_PATH}.tmp.XXXXXX" 2>/dev/null || true)',
  '  if [ -n "$_t3_htmp" ]; then',
  '    printf \'%s %s\\n\' "$$" "$_T3_HEAVY_WHO" > "$_t3_htmp" 2>/dev/null && mv -f "$_t3_htmp" "$_T3_HEAVY_HOLDER_PATH" 2>/dev/null || rm -f "$_t3_htmp" 2>/dev/null || true',
  "  fi",
  "fi",
  '_t3_hpath="${_T3_HEAVY_HOLDER_PATH:-}"',
  '_t3_hjson="${_T3_HEAVY_HOLDER_JSON:-}"',
  '_t3_id="${_T3_HEAVY_JOB_ID:-}"',
  "unset _T3_HEAVY_PID_FILE _T3_HEAVY_MARK _T3_HEAVY_WAITER _T3_HEAVY_HOLDER_JSON _T3_HEAVY_META_PREFIX _T3_HEAVY_HOLDER_PATH _T3_HEAVY_WHO _T3_HEAVY_JOB_ID",
  "export HEAVY_JOBS_LOCKED=1",
  "_t3_cleanup() {",
  '  if [ -n "$_t3_hpath" ] && [ ! -L "$_t3_hpath" ]; then',
  '    { read -r _t3_hp _ < "$_t3_hpath"; } 2>/dev/null && [ "$_t3_hp" = "$$" ] && rm -f "$_t3_hpath" 2>/dev/null || true',
  "  fi",
  '  if [ -n "$_t3_hjson" ] && [ -n "$_t3_id" ] && [ -f "$_t3_hjson" ]; then',
  '    grep -Fq "\\"id\\":\\"$_t3_id\\"" "$_t3_hjson" 2>/dev/null && rm -f "$_t3_hjson" 2>/dev/null || true',
  "  fi",
  "}",
  "trap : INT",
  "trap '_t3_cleanup; exit 143' TERM",
  "trap '_t3_cleanup; exit 129' HUP",
  '"$@"',
  "_t3_st=$?",
  "_t3_cleanup",
  'exit "$_t3_st"',
].join("\n");

// Holds the OS lockf/flock lock for an in-process async callback, signaling readiness on stdout
// and releasing the lock cleanly once stdin closes or receives a line.
const INNER_HOLD_LOCK_SCRIPT = [
  'printf \'%s\\n\' "$$" > "$_T3_HEAVY_PID_FILE" 2>/dev/null || true',
  ': > "$_T3_HEAVY_MARK" 2>/dev/null || true',
  'if [ -n "${_T3_HEAVY_WAITER:-}" ]; then rm -f "$_T3_HEAVY_WAITER" 2>/dev/null || true; fi',
  'if [ -n "${_T3_HEAVY_HOLDER_JSON:-}" ] && [ -n "${_T3_HEAVY_META_PREFIX:-}" ]; then',
  '  _t3_started=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || true)',
  '  _t3_tmp="${_T3_HEAVY_HOLDER_JSON}.tmp.$$"',
  '  printf \'%s,"pid":%s,"startedAt":"%s"}\\n\' "$_T3_HEAVY_META_PREFIX" "$$" "$_t3_started" > "$_t3_tmp" 2>/dev/null && mv -f "$_t3_tmp" "$_T3_HEAVY_HOLDER_JSON" 2>/dev/null || rm -f "$_t3_tmp" 2>/dev/null || true',
  "fi",
  'if [ -n "${_T3_HEAVY_HOLDER_PATH:-}" ] && [ ! -L "$_T3_HEAVY_HOLDER_PATH" ]; then',
  '  _t3_htmp=$(mktemp "${_T3_HEAVY_HOLDER_PATH}.tmp.XXXXXX" 2>/dev/null || true)',
  '  if [ -n "$_t3_htmp" ]; then',
  '    printf \'%s %s\\n\' "$$" "$_T3_HEAVY_WHO" > "$_t3_htmp" 2>/dev/null && mv -f "$_t3_htmp" "$_T3_HEAVY_HOLDER_PATH" 2>/dev/null || rm -f "$_t3_htmp" 2>/dev/null || true',
  "  fi",
  "fi",
  '_t3_hpath="${_T3_HEAVY_HOLDER_PATH:-}"',
  '_t3_hjson="${_T3_HEAVY_HOLDER_JSON:-}"',
  '_t3_id="${_T3_HEAVY_JOB_ID:-}"',
  "_t3_cleanup() {",
  '  if [ -n "$_t3_hpath" ] && [ ! -L "$_t3_hpath" ]; then',
  '    { read -r _t3_hp _ < "$_t3_hpath"; } 2>/dev/null && [ "$_t3_hp" = "$$" ] && rm -f "$_t3_hpath" 2>/dev/null || true',
  "  fi",
  '  if [ -n "$_t3_hjson" ] && [ -n "$_t3_id" ] && [ -f "$_t3_hjson" ]; then',
  '    grep -Fq "\\"id\\":\\"$_t3_id\\"" "$_t3_hjson" 2>/dev/null && rm -f "$_t3_hjson" 2>/dev/null || true',
  "  fi",
  "}",
  "trap '_t3_cleanup; exit 143' TERM",
  "trap '_t3_cleanup; exit 129' HUP",
  "printf 'LOCKED\\n'",
  "read -r _ || true",
  "_t3_cleanup",
  "exit 0",
].join("\n");

function resolveHeavyQueuePaths(options: HeavyQueuePathOptions): HeavyQueuePaths {
  const env = options.env ?? process.env;
  const lockPath =
    options.lockPath ??
    (env[HEAVY_LOCK_PATH_ENV]?.trim() ? env[HEAVY_LOCK_PATH_ENV]!.trim() : DEFAULT_HEAVY_LOCK_PATH);
  const holderPath =
    options.holderPath ??
    (env[HEAVY_HOLDER_PATH_ENV]?.trim()
      ? env[HEAVY_HOLDER_PATH_ENV]!.trim()
      : DEFAULT_HEAVY_HOLDER_PATH);
  const queueDir = NodePath.join(options.stateDir, "heavy-queue");
  return {
    lockPath,
    holderPath,
    queueDir,
    holderJsonPath: NodePath.join(queueDir, "holder.json"),
    waitersDir: NodePath.join(queueDir, "waiters"),
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const rawPath = env.PATH ?? "";
  for (const dir of rawPath.split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveLockTool(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): LockTool | null {
  if (platform === "win32") return null;
  if (isExecutableFile("/usr/bin/lockf")) {
    return {
      kind: "lockf",
      command: "/usr/bin/lockf",
      tryArgs: (lockPath) => ["-k", "-s", "-t", "0", lockPath],
      blockArgs: (lockPath) => ["-k", lockPath],
    };
  }
  const flock = findExecutableOnPath("flock", env);
  if (flock !== null) {
    return {
      kind: "flock",
      command: flock,
      tryArgs: (lockPath) => ["-o", "-n", "-E", String(LOCK_BUSY_EXIT_CODE), lockPath],
      blockArgs: (lockPath) => ["-o", lockPath],
    };
  }
  return null;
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

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const stat = NodeFS.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function readParentCommand(pid: number): string | null | undefined {
  const ppidResult = NodeChildProcess.spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (ppidResult.error) return undefined;
  if (ppidResult.status !== 0) return null;
  const ppid = ppidResult.stdout.trim();
  if (!/^\d+$/.test(ppid)) return null;

  const commResult = NodeChildProcess.spawnSync("ps", ["-o", "comm=", "-p", ppid], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (commResult.error) return undefined;
  if (commResult.status !== 0) return null;
  return commResult.stdout.trim();
}

function isValidLockHolderPid(pid: number, lockHeld: boolean): boolean {
  if (!isProcessAlive(pid)) return false;
  const parentComm = readParentCommand(pid);
  if (parentComm === undefined) return lockHeld;
  if (parentComm === null) return false;
  return /(?:^|\/)(?:lockf|flock)$/.test(parentComm);
}

function probeLockHeld(lockTool: LockTool, lockPath: string): boolean {
  if (!NodeFS.existsSync(lockPath)) return false;
  const result = NodeChildProcess.spawnSync(
    lockTool.command,
    [...lockTool.tryArgs(lockPath), "/bin/sh", "-c", ":"],
    {
      stdio: "ignore",
      timeout: 3_000,
    },
  );
  return result.status === LOCK_BUSY_EXIT_CODE;
}

function readExternalHolderFile(
  holderPath: string,
): { readonly pid: number; readonly who: string } | null {
  if (!isRegularNonSymlinkFile(holderPath)) return null;
  try {
    const firstLine = NodeFS.readFileSync(holderPath, "utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!firstLine) return null;
    const match = /^(\d+)\s+(.+)$/.exec(firstLine);
    if (!match) return null;
    const pid = Number.parseInt(match[1]!, 10);
    const who = match[2]!.trim();
    if (!Number.isInteger(pid) || pid <= 0 || !who) return null;
    return { pid, who };
  } catch {
    return null;
  }
}

function isJobSource(value: unknown): value is HeavyQueueJobSource {
  return value === "t3-cli" || value === "t3-mcp" || value === "external";
}

function readRichHolderFile(holderJsonPath: string): RichHolderRecord | null {
  if (!isRegularNonSymlinkFile(holderJsonPath)) return null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(holderJsonPath, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      typeof parsed.who !== "string" ||
      !Array.isArray(parsed.command) ||
      !parsed.command.every((arg) => typeof arg === "string") ||
      typeof parsed.cwd !== "string" ||
      !isJobSource(parsed.source) ||
      typeof parsed.startedAt !== "string" ||
      typeof parsed.foreground !== "boolean"
    ) {
      return null;
    }
    return {
      id: parsed.id,
      pid: parsed.pid,
      who: parsed.who,
      command: parsed.command,
      cwd: parsed.cwd,
      repo: typeof parsed.repo === "string" ? parsed.repo : null,
      branch: typeof parsed.branch === "string" ? parsed.branch : null,
      source: parsed.source,
      startedAt: parsed.startedAt,
      foreground: parsed.foreground,
    };
  } catch {
    return null;
  }
}

function readWaiters(waitersDir: string, activeHolderId: string | null): Array<HeavyQueueWaiter> {
  let entries: Array<string>;
  try {
    entries = NodeFS.readdirSync(waitersDir);
  } catch {
    return [];
  }
  const waiters: Array<HeavyQueueWaiter> = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const filePath = NodePath.join(waitersDir, name);
    if (!isRegularNonSymlinkFile(filePath)) continue;
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (
        typeof parsed.id !== "string" ||
        typeof parsed.pid !== "number" ||
        !Number.isInteger(parsed.pid) ||
        typeof parsed.who !== "string" ||
        !Array.isArray(parsed.command) ||
        !parsed.command.every((arg) => typeof arg === "string") ||
        typeof parsed.cwd !== "string" ||
        !isJobSource(parsed.source) ||
        typeof parsed.queuedAt !== "string"
      ) {
        continue;
      }
      if (!isProcessAlive(parsed.pid)) {
        try {
          NodeFS.unlinkSync(filePath);
        } catch {
          // Best-effort stale waiter cleanup.
        }
        continue;
      }
      if (activeHolderId !== null && parsed.id === activeHolderId) continue;
      waiters.push({
        id: parsed.id,
        pid: parsed.pid,
        who: parsed.who,
        command: parsed.command,
        cwd: parsed.cwd,
        repo: typeof parsed.repo === "string" ? parsed.repo : null,
        branch: typeof parsed.branch === "string" ? parsed.branch : null,
        source: parsed.source,
        queuedAt: parsed.queuedAt,
      });
    } catch {
      continue;
    }
  }
  waiters.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
  return waiters;
}

export function readHeavyQueueStatus(options: HeavyQueuePathOptions): HeavyQueueStatus {
  const paths = resolveHeavyQueuePaths(options);
  const lockTool = resolveLockTool(options.platform, options.env ?? process.env);
  if (lockTool === null) {
    return {
      available: false,
      lockPath: paths.lockPath,
      locked: false,
      holder: null,
      waiters: [],
    };
  }

  const locked = probeLockHeld(lockTool, paths.lockPath);
  const rich = readRichHolderFile(paths.holderJsonPath);
  const external = readExternalHolderFile(paths.holderPath);

  let holder: HeavyQueueHolder | null = null;
  if (locked) {
    const richValid = rich !== null && isValidLockHolderPid(rich.pid, true);
    const externalValid = external !== null && isValidLockHolderPid(external.pid, true);
    if (richValid && (!externalValid || external.pid === rich.pid)) {
      holder = {
        id: rich.id,
        pid: rich.pid,
        who: rich.who,
        command: [...rich.command],
        cwd: rich.cwd,
        repo: rich.repo,
        branch: rich.branch,
        source: rich.source,
        startedAt: rich.startedAt,
        foreground: rich.foreground,
      };
    } else if (externalValid) {
      holder = {
        id: null,
        pid: external.pid,
        who: external.who,
        command: null,
        cwd: null,
        repo: null,
        branch: null,
        source: "external",
        startedAt: null,
        foreground: null,
      };
    } else if (richValid) {
      holder = {
        id: rich.id,
        pid: rich.pid,
        who: rich.who,
        command: [...rich.command],
        cwd: rich.cwd,
        repo: rich.repo,
        branch: rich.branch,
        source: rich.source,
        startedAt: rich.startedAt,
        foreground: rich.foreground,
      };
    }
  } else if (rich !== null && !isProcessAlive(rich.pid)) {
    try {
      NodeFS.unlinkSync(paths.holderJsonPath);
    } catch {
      // Best-effort stale metadata cleanup.
    }
  }

  const waiters = readWaiters(paths.waitersDir, holder?.id ?? null);
  return {
    available: true,
    lockPath: paths.lockPath,
    locked,
    holder,
    waiters,
  };
}

function shellQuoteArg(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function describeHeavyJob(
  command: ReadonlyArray<string>,
  cwd: string,
): { readonly who: string; readonly repo: string | null; readonly branch: string | null } {
  let line = command.map(shellQuoteArg).join(" ");
  if (line.length > MAX_COMMAND_LINE_CHARS) {
    line = `${line.slice(0, MAX_COMMAND_LINE_CHARS - 3)}...`;
  }

  let repo: string | null = null;
  let branch: string | null = null;
  const commonResult = NodeChildProcess.spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, encoding: "utf8", timeout: 2_000 },
  );
  if (!commonResult.error && commonResult.status === 0) {
    const commonDir = commonResult.stdout.trim();
    if (commonDir) {
      const root = NodePath.dirname(commonDir);
      repo =
        NodePath.basename(root) === "main"
          ? NodePath.basename(NodePath.dirname(root))
          : NodePath.basename(root);
      const branchResult = NodeChildProcess.spawnSync("git", ["branch", "--show-current"], {
        cwd,
        encoding: "utf8",
        timeout: 2_000,
      });
      if (!branchResult.error && branchResult.status === 0) {
        const currentBranch = branchResult.stdout.trim();
        if (currentBranch) branch = currentBranch;
      }
    }
  }

  const rawWho = repo !== null ? `${repo}${branch !== null ? ` on ${branch}` : ""}: ${line}` : line;
  const who = rawWho.replace(/[\r\n]+/g, " ").trim();
  return { who, repo, branch };
}

class BoundedOutputCollector {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly headChunks: Array<Buffer> = [];
  private headBytes = 0;
  private readonly tailChunks: Array<Buffer> = [];
  private tailBytes = 0;
  private totalBytes = 0;
  private truncatedFlag = false;

  constructor(maxBytes: number) {
    this.headLimit = Math.max(1, Math.floor(maxBytes / 4));
    this.tailLimit = Math.max(1, maxBytes - this.headLimit);
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.headBytes < this.headLimit) {
      const remaining = this.headLimit - this.headBytes;
      if (chunk.length <= remaining) {
        this.headChunks.push(chunk);
        this.headBytes += chunk.length;
        return;
      }
      this.headChunks.push(chunk.subarray(0, remaining));
      this.headBytes += remaining;
      chunk = chunk.subarray(remaining);
    }

    if (this.tailBytes + chunk.length > this.tailLimit) {
      this.truncatedFlag = true;
    }
    if (chunk.length >= this.tailLimit) {
      this.tailChunks.length = 0;
      this.tailChunks.push(chunk.subarray(chunk.length - this.tailLimit));
      this.tailBytes = this.tailLimit;
      return;
    }
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.tailLimit && this.tailChunks.length > 0) {
      const overflow = this.tailBytes - this.tailLimit;
      const first = this.tailChunks[0]!;
      if (first.length <= overflow) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(overflow);
        this.tailBytes -= overflow;
      }
    }
  }

  finish(): { readonly text: string; readonly truncated: boolean } {
    const head = Buffer.concat(this.headChunks).toString("utf8");
    const tail = Buffer.concat(this.tailChunks).toString("utf8");
    if (!this.truncatedFlag) {
      return { text: head + tail, truncated: false };
    }
    const omitted = Math.max(0, this.totalBytes - this.headBytes - this.tailBytes);
    return {
      text: `${head}\n... [truncated ${omitted} bytes] ...\n${tail}`,
      truncated: true,
    };
  }
}

export interface RunHeavyJobOptions extends HeavyQueuePathOptions {
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly source: HeavyQueueJobSource;
  readonly foreground?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stdio?: "inherit" | "pipe" | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onWaiting?: (info: {
    readonly lockPath: string;
    readonly holder: HeavyQueueHolder | null;
  }) => void;
}

interface SpawnCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

const SIGNAL_EXIT_OFFSET = 128;
const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

function signalToExitCode(signal: NodeJS.Signals | null): number {
  if (signal === null) return 1;
  return SIGNAL_EXIT_OFFSET + (SIGNAL_NUMBERS[signal] ?? 15);
}

function killChildTree(
  child: NodeChildProcess.ChildProcess,
  detached: boolean,
  platform: NodeJS.Platform,
): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (detached && platform !== "win32") {
      process.kill(-pid, "SIGTERM");
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      if (detached && platform !== "win32") {
        process.kill(-pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // Already exited.
    }
  }, 500);
  timer.unref();
}

function listDescendantPids(rootPid: number): Array<number> {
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
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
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

function readPositivePidFile(filePath: string): number | null {
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function signalPids(pids: ReadonlyArray<number>, signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * In inherit mode, macOS lockf holds the lock fd in its own process, so killing lockf while its
 * child is running releases the lock early. Signal the inner shell's descendants instead and let
 * lockf exit only after the command stops; kill lockf directly only while still waiting.
 */
function stopSpawnedJob(input: {
  readonly child: NodeChildProcess.ChildProcess;
  readonly detached: boolean;
  readonly platform: NodeJS.Platform;
  readonly signal: NodeJS.Signals;
  readonly pidFile?: string | undefined;
  readonly isHoldingLock?: (() => boolean) | undefined;
}): void {
  if (input.detached || input.platform === "win32" || !input.isHoldingLock?.()) {
    killChildTree(input.child, input.detached, input.platform);
    return;
  }
  const shPid = input.pidFile === undefined ? null : readPositivePidFile(input.pidFile);
  if (shPid === null) {
    return;
  }
  const descendants = listDescendantPids(shPid);
  if (descendants.length > 0) {
    signalPids(descendants, input.signal);
    const timer = setTimeout(() => {
      const remaining = listDescendantPids(shPid);
      if (remaining.length > 0) {
        signalPids(remaining, "SIGKILL");
      }
    }, 500);
    timer.unref();
    return;
  }
  // Inner shell holds the lock but has not spawned the child yet; stop it cleanly via its trap.
  signalPids([shPid], "SIGTERM");
  const retryTimer = setTimeout(() => {
    const lateDescendants = listDescendantPids(shPid);
    if (lateDescendants.length > 0) {
      signalPids(lateDescendants, "SIGKILL");
    }
  }, 500);
  retryTimer.unref();
}

function spawnCommand(input: {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly stdio: "inherit" | "pipe";
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal | undefined;
  readonly pidFile?: string | undefined;
  readonly isHoldingLock?: (() => boolean) | undefined;
}): Promise<SpawnCommandResult> {
  return new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      resolve({
        exitCode: 130,
        stdout: "",
        stderr: "",
        timedOut: false,
        truncated: false,
      });
      return;
    }

    const detached = input.stdio === "pipe" && input.platform !== "win32";
    const child = NodeChildProcess.spawn(input.executable, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      stdio: input.stdio === "inherit" ? "inherit" : ["ignore", "pipe", "pipe"],
      detached,
    });

    const stdoutCollector =
      input.stdio === "pipe" ? new BoundedOutputCollector(input.maxOutputBytes) : null;
    const stderrCollector =
      input.stdio === "pipe" ? new BoundedOutputCollector(input.maxOutputBytes) : null;

    if (stdoutCollector && child.stdout) {
      child.stdout.on("data", (chunk: Buffer) => stdoutCollector.push(chunk));
    }
    if (stderrCollector && child.stderr) {
      child.stderr.on("data", (chunk: Buffer) => stderrCollector.push(chunk));
    }

    let timedOut = false;
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const stopWith = (sig: NodeJS.Signals) => {
      stopSpawnedJob({
        child,
        detached,
        platform: input.platform,
        signal: sig,
        pidFile: input.pidFile,
        isHoldingLock: input.isHoldingLock,
      });
    };

    const onAbort = () => stopWith("SIGTERM");

    const onProcessSigInt = () => {
      // With a controlling TTY, the kernel already sends SIGINT to the foreground process group.
      if (!process.stdin.isTTY) {
        stopWith("SIGINT");
      }
    };
    const onProcessSigTerm = () => stopWith("SIGTERM");
    const onProcessSigHup = () => stopWith("SIGHUP");

    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (input.stdio === "inherit") {
      process.on("SIGINT", onProcessSigInt);
      process.on("SIGTERM", onProcessSigTerm);
      process.on("SIGHUP", onProcessSigHup);
    }

    if (input.timeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        stopWith("SIGTERM");
      }, input.timeoutMs);
      timeoutHandle.unref();
    }

    const cleanupListeners = () => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (input.signal) input.signal.removeEventListener("abort", onAbort);
      if (input.stdio === "inherit") {
        process.off("SIGINT", onProcessSigInt);
        process.off("SIGTERM", onProcessSigTerm);
        process.off("SIGHUP", onProcessSigHup);
      }
    };

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(error);
    });

    child.once("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      const out = stdoutCollector?.finish() ?? { text: "", truncated: false };
      const err = stderrCollector?.finish() ?? { text: "", truncated: false };
      resolve({
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : (code ?? signalToExitCode(sig)),
        stdout: out.text,
        stderr: err.text,
        timedOut,
        truncated: out.truncated || err.truncated,
      });
    });
  });
}

function ensurePrivateDirectory(dir: string): void {
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    NodeFS.chmodSync(dir, 0o700);
  } catch {
    // Best-effort permissions tightening.
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tempPath = `${filePath}.tmp.${process.pid}.${NodeCrypto.randomUUID().slice(0, 8)}`;
  NodeFS.writeFileSync(tempPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tempPath, filePath);
}

function removeFileIfExists(filePath: string): void {
  try {
    NodeFS.unlinkSync(filePath);
  } catch {
    // Already removed.
  }
}

function cleanupOwnHolderFiles(paths: HeavyQueuePaths, jobId: string): void {
  const rich = readRichHolderFile(paths.holderJsonPath);
  if (rich !== null && rich.id === jobId) {
    removeFileIfExists(paths.holderJsonPath);
    if (isRegularNonSymlinkFile(paths.holderPath)) {
      const ext = readExternalHolderFile(paths.holderPath);
      if (ext !== null && ext.pid === rich.pid) {
        removeFileIfExists(paths.holderPath);
      }
    }
  }
}

export async function runHeavyJob(options: RunHeavyJobOptions): Promise<HeavyQueueRunResult> {
  if (
    options.command.length === 0 ||
    !options.command[0] ||
    options.command[0].trim().length === 0
  ) {
    throw new Error("The command executable cannot be empty.");
  }

  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  // Desktop backends and CLI shims run under ELECTRON_RUN_AS_NODE=1; strip it so Electron-based
  // heavy jobs (desktop tests, packaging, editors) launch normally.
  delete baseEnv.ELECTRON_RUN_AS_NODE;
  const platform = options.platform;
  const stdio = options.stdio ?? "pipe";
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const foreground = options.foreground === true;

  // An ancestor already holds the lock, so run directly to avoid deadlocking.
  if (baseEnv[HEAVY_JOBS_LOCKED_ENV] === "1") {
    const result = await spawnCommand({
      executable: options.command[0],
      args: options.command.slice(1),
      cwd: options.cwd,
      env: baseEnv,
      platform,
      stdio,
      timeoutMs: options.timeoutMs,
      maxOutputBytes,
      signal: options.signal,
    });
    return { ...result, waitedMs: 0 };
  }

  const niceBin =
    !foreground && platform !== "win32" ? findExecutableOnPath("nice", baseEnv) : null;
  const execCommand =
    niceBin !== null ? [niceBin, "-n", "10", "--", ...options.command] : [...options.command];
  const lockTool = resolveLockTool(platform, baseEnv);

  if (lockTool === null) {
    const result = await spawnCommand({
      executable: execCommand[0]!,
      args: execCommand.slice(1),
      cwd: options.cwd,
      env: { ...baseEnv, [HEAVY_JOBS_LOCKED_ENV]: "1" },
      platform,
      stdio,
      timeoutMs: options.timeoutMs,
      maxOutputBytes,
      signal: options.signal,
    });
    return { ...result, waitedMs: 0 };
  }

  const paths = resolveHeavyQueuePaths(options);
  ensurePrivateDirectory(paths.queueDir);
  ensurePrivateDirectory(paths.waitersDir);

  const jobId = NodeCrypto.randomUUID();
  const { who, repo, branch } = describeHeavyJob(options.command, options.cwd);
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-"));
  const pidPath = NodePath.join(tmpDir, "sh.pid");
  const markPath = NodePath.join(tmpDir, "started");
  const waiterPath = NodePath.join(paths.waitersDir, `${jobId}.json`);
  const isHoldingLock = () => NodeFS.existsSync(markPath);

  const metaPrefix = JSON.stringify({
    id: jobId,
    who,
    command: [...options.command],
    cwd: options.cwd,
    repo,
    branch,
    source: options.source,
    foreground,
  }).slice(0, -1);

  const buildInnerEnv = (includeWaiter: boolean): NodeJS.ProcessEnv => ({
    ...baseEnv,
    _T3_HEAVY_PID_FILE: pidPath,
    _T3_HEAVY_MARK: markPath,
    _T3_HEAVY_HOLDER_JSON: paths.holderJsonPath,
    _T3_HEAVY_META_PREFIX: metaPrefix,
    _T3_HEAVY_HOLDER_PATH: paths.holderPath,
    _T3_HEAVY_WHO: who,
    _T3_HEAVY_JOB_ID: jobId,
    ...(includeWaiter ? { _T3_HEAVY_WAITER: waiterPath } : {}),
  });

  const startMs = Date.now();
  const remainingTimeoutMs = () => {
    if (options.timeoutMs === undefined) return undefined;
    return Math.max(1, options.timeoutMs - (Date.now() - startMs));
  };

  try {
    const firstAttempt = await spawnCommand({
      executable: lockTool.command,
      args: [
        ...lockTool.tryArgs(paths.lockPath),
        "/bin/sh",
        "-c",
        INNER_LOCK_SCRIPT,
        "t3-heavy",
        ...execCommand,
      ],
      cwd: options.cwd,
      env: buildInnerEnv(false),
      platform,
      stdio,
      timeoutMs: remainingTimeoutMs(),
      maxOutputBytes,
      signal: options.signal,
      pidFile: pidPath,
      isHoldingLock,
    });

    if (firstAttempt.exitCode !== LOCK_BUSY_EXIT_CODE || NodeFS.existsSync(markPath)) {
      return { ...firstAttempt, waitedMs: 0 };
    }

    const waitStartedAt = Date.now();
    const waiterRecord: HeavyQueueWaiter = {
      id: jobId,
      pid: process.pid,
      who,
      command: [...options.command],
      cwd: options.cwd,
      repo,
      branch,
      source: options.source,
      queuedAt: new Date(waitStartedAt).toISOString(),
    };
    writeJsonAtomic(waiterPath, waiterRecord);

    const status = readHeavyQueueStatus(options);
    options.onWaiting?.({ lockPath: paths.lockPath, holder: status.holder });

    const blockedAttempt = await spawnCommand({
      executable: lockTool.command,
      args: [
        ...lockTool.blockArgs(paths.lockPath),
        "/bin/sh",
        "-c",
        INNER_LOCK_SCRIPT,
        "t3-heavy",
        ...execCommand,
      ],
      cwd: options.cwd,
      env: buildInnerEnv(true),
      platform,
      stdio,
      timeoutMs: remainingTimeoutMs(),
      maxOutputBytes,
      signal: options.signal,
      pidFile: pidPath,
      isHoldingLock,
    });

    let waitedMs = Math.max(0, Date.now() - waitStartedAt);
    try {
      const markStat = NodeFS.statSync(markPath);
      waitedMs = Math.max(0, Math.round(markStat.mtimeMs - waitStartedAt));
    } catch {
      // Timed out or aborted before acquiring the lock.
    }

    return {
      ...blockedAttempt,
      waitedMs,
    };
  } finally {
    removeFileIfExists(waiterPath);
    cleanupOwnHolderFiles(paths, jobId);
    try {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  }
}

export interface WithHeavyQueueLockOptions extends HeavyQueuePathOptions {
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly source: HeavyQueueJobSource;
  readonly foreground?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onWaiting?: (info: {
    readonly lockPath: string;
    readonly holder: HeavyQueueHolder | null;
  }) => void;
}

interface LockHoldAttempt {
  readonly acquired: boolean;
  readonly release: () => Promise<void>;
}

function spawnLockHolder(input: {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
}): Promise<LockHoldAttempt> {
  return new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new Error("Aborted while waiting for the heavy job queue."));
      return;
    }

    const child = NodeChildProcess.spawn(input.executable, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    let acquired = false;
    let outBuf = "";
    let errBuf = "";
    let closeResolve: (() => void) | undefined;
    const closed = new Promise<void>((res) => {
      closeResolve = res;
    });

    const release = async () => {
      try {
        child.stdin?.end("\n");
      } catch {
        // Stdin already closed.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }, 2_000);
      killTimer.unref();
      await closed;
      clearTimeout(killTimer);
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      if (!settled) {
        settled = true;
        reject(new Error("Aborted while waiting for the heavy job queue."));
      }
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanupSignal = () => {
      input.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (acquired || settled) return;
      outBuf += chunk.toString("utf8");
      if (outBuf.includes("LOCKED\n")) {
        acquired = true;
        settled = true;
        cleanupSignal();
        resolve({ acquired: true, release });
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBuf.length < 4096) errBuf += chunk.toString("utf8");
    });

    child.once("error", (error) => {
      cleanupSignal();
      closeResolve?.();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });

    child.once("close", (code) => {
      cleanupSignal();
      closeResolve?.();
      if (settled) return;
      settled = true;
      if (code === LOCK_BUSY_EXIT_CODE) {
        resolve({ acquired: false, release: async () => {} });
        return;
      }
      reject(
        new Error(
          errBuf.trim() || `Heavy queue lock helper exited with code ${code ?? "unknown"}.`,
        ),
      );
    });
  });
}

/**
 * Acquires the shared heavy-job queue lock for the duration of `fn`, then releases it immediately.
 * When an ancestor already holds the lock or no OS lock tool is available, runs `fn` directly.
 */
export async function withHeavyQueueLock<T>(
  options: WithHeavyQueueLockOptions,
  fn: () => Promise<T>,
): Promise<{ readonly value: T; readonly waitedMs: number }> {
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  if (baseEnv[HEAVY_JOBS_LOCKED_ENV] === "1") {
    return { value: await fn(), waitedMs: 0 };
  }

  const lockTool = resolveLockTool(options.platform, baseEnv);
  if (lockTool === null) {
    return { value: await fn(), waitedMs: 0 };
  }

  const paths = resolveHeavyQueuePaths(options);
  ensurePrivateDirectory(paths.queueDir);
  ensurePrivateDirectory(paths.waitersDir);

  const jobId = NodeCrypto.randomUUID();
  const { who, repo, branch } = describeHeavyJob(options.command, options.cwd);
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-"));
  const pidPath = NodePath.join(tmpDir, "sh.pid");
  const markPath = NodePath.join(tmpDir, "started");
  const waiterPath = NodePath.join(paths.waitersDir, `${jobId}.json`);
  const foreground = options.foreground === true;

  const metaPrefix = JSON.stringify({
    id: jobId,
    who,
    command: [...options.command],
    cwd: options.cwd,
    repo,
    branch,
    source: options.source,
    foreground,
  }).slice(0, -1);

  const buildInnerEnv = (includeWaiter: boolean): NodeJS.ProcessEnv => ({
    ...baseEnv,
    _T3_HEAVY_PID_FILE: pidPath,
    _T3_HEAVY_MARK: markPath,
    _T3_HEAVY_HOLDER_JSON: paths.holderJsonPath,
    _T3_HEAVY_META_PREFIX: metaPrefix,
    _T3_HEAVY_HOLDER_PATH: paths.holderPath,
    _T3_HEAVY_WHO: who,
    _T3_HEAVY_JOB_ID: jobId,
    ...(includeWaiter ? { _T3_HEAVY_WAITER: waiterPath } : {}),
  });

  let release: (() => Promise<void>) | undefined;
  let waitedMs = 0;

  try {
    const firstAttempt = await spawnLockHolder({
      executable: lockTool.command,
      args: [
        ...lockTool.tryArgs(paths.lockPath),
        "/bin/sh",
        "-c",
        INNER_HOLD_LOCK_SCRIPT,
        "t3-heavy",
      ],
      cwd: options.cwd,
      env: buildInnerEnv(false),
      signal: options.signal,
    });

    if (firstAttempt.acquired) {
      release = firstAttempt.release;
    } else {
      const waitStartedAt = Date.now();
      const waiterRecord: HeavyQueueWaiter = {
        id: jobId,
        pid: process.pid,
        who,
        command: [...options.command],
        cwd: options.cwd,
        repo,
        branch,
        source: options.source,
        queuedAt: new Date(waitStartedAt).toISOString(),
      };
      writeJsonAtomic(waiterPath, waiterRecord);

      const status = readHeavyQueueStatus(options);
      options.onWaiting?.({ lockPath: paths.lockPath, holder: status.holder });

      const blockedAttempt = await spawnLockHolder({
        executable: lockTool.command,
        args: [
          ...lockTool.blockArgs(paths.lockPath),
          "/bin/sh",
          "-c",
          INNER_HOLD_LOCK_SCRIPT,
          "t3-heavy",
        ],
        cwd: options.cwd,
        env: buildInnerEnv(true),
        signal: options.signal,
      });
      waitedMs = Math.max(0, Date.now() - waitStartedAt);
      release = blockedAttempt.release;
    }

    const value = await fn();
    return { value, waitedMs };
  } finally {
    if (release) {
      await release();
    }
    removeFileIfExists(waiterPath);
    cleanupOwnHolderFiles(paths, jobId);
    try {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  }
}
