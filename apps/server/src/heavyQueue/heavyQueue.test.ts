// oxlint-disable effecttsgo/node-builtin-import -- Tests real subprocess lockf/flock locking and filesystem fixture setup.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";

import { executeRunCommand, runCommand } from "../cli/run.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HeavyQueueService from "./HeavyQueueService.ts";
import {
  HEAVY_HOLDER_PATH_ENV,
  HEAVY_JOBS_LOCKED_ENV,
  HEAVY_LOCK_PATH_ENV,
  readHeavyQueueStatus,
  resolveLockTool,
  runHeavyJob,
} from "./heavyQueueCore.ts";

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env[HEAVY_JOBS_LOCKED_ENV];
  delete env[HEAVY_LOCK_PATH_ENV];
  delete env[HEAVY_HOLDER_PATH_ENV];
  return env;
}

function makeTempFixture(prefix: string) {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  const stateDir = NodePath.join(root, "state");
  const lockPath = NodePath.join(root, "heavy-jobs.lock");
  const holderPath = NodePath.join(root, "heavy-jobs.holder");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  return {
    root,
    stateDir,
    lockPath,
    holderPath,
    cleanup: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

function applyTestHeavyEnv(lockPath: string, holderPath: string): () => void {
  const prevLock = process.env[HEAVY_LOCK_PATH_ENV];
  const prevHolder = process.env[HEAVY_HOLDER_PATH_ENV];
  const prevLocked = process.env[HEAVY_JOBS_LOCKED_ENV];
  process.env[HEAVY_LOCK_PATH_ENV] = lockPath;
  process.env[HEAVY_HOLDER_PATH_ENV] = holderPath;
  delete process.env[HEAVY_JOBS_LOCKED_ENV];
  return () => {
    if (prevLock === undefined) delete process.env[HEAVY_LOCK_PATH_ENV];
    else process.env[HEAVY_LOCK_PATH_ENV] = prevLock;
    if (prevHolder === undefined) delete process.env[HEAVY_HOLDER_PATH_ENV];
    else process.env[HEAVY_HOLDER_PATH_ENV] = prevHolder;
    if (prevLocked !== undefined) process.env[HEAVY_JOBS_LOCKED_ENV] = prevLocked;
  };
}

const hostPlatform = HostProcess.Platform.defaultValue();
const hasLockTool = resolveLockTool(hostPlatform) !== null;

describe("heavy queue core", () => {
  it.skipIf(!hasLockTool)(
    "serializes concurrent T3 heavy jobs and exposes holder and waiters in status",
    async () => {
      const fixture = makeTempFixture("t3-heavy-concurrent-");
      try {
        const eventsFile = NodePath.join(fixture.root, "events.log");
        const gateFile = NodePath.join(fixture.root, "release-a");
        const env = cleanEnv();

        const jobA = runHeavyJob({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env,
          cwd: fixture.root,
          source: "t3-mcp",
          command: [
            process.execPath,
            "-e",
            `
              const fs = require("node:fs");
              fs.appendFileSync(${JSON.stringify(eventsFile)}, "A:start\\n");
              const poll = () => {
                if (fs.existsSync(${JSON.stringify(gateFile)})) {
                  fs.appendFileSync(${JSON.stringify(eventsFile)}, "A:end\\n");
                  process.exit(0);
                }
                setTimeout(poll, 20);
              };
              poll();
            `,
          ],
        });

        await expect
          .poll(
            () => {
              const status = readHeavyQueueStatus({
                stateDir: fixture.stateDir,
                lockPath: fixture.lockPath,
                holderPath: fixture.holderPath,
                platform: hostPlatform,
                env,
              });
              return status.locked && status.holder?.source === "t3-mcp";
            },
            { timeout: 5_000, interval: 25 },
          )
          .toBe(true);

        // Verify the parent-process check recognizes T3's holder file as running under lockf/flock.
        const holderLine = NodeFS.readFileSync(fixture.holderPath, "utf8").trim();
        const [pidStr] = holderLine.split(/\s+/, 2);
        const ppid = NodeChildProcess.execFileSync("ps", ["-o", "ppid=", "-p", pidStr!], {
          encoding: "utf8",
        }).trim();
        const comm = NodeChildProcess.execFileSync("ps", ["-o", "comm=", "-p", ppid], {
          encoding: "utf8",
        }).trim();
        expect(comm).toMatch(/(?:^|\/)(?:lockf|flock)$/);

        let waitingHolderWho: string | null = null;
        const jobB = runHeavyJob({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env,
          cwd: fixture.root,
          source: "t3-cli",
          onWaiting: ({ holder }) => {
            waitingHolderWho = holder?.who ?? null;
          },
          command: [
            process.execPath,
            "-e",
            `
              const fs = require("node:fs");
              fs.appendFileSync(${JSON.stringify(eventsFile)}, "B:start\\nB:end\\n");
            `,
          ],
        });

        await expect
          .poll(
            () => {
              const status = readHeavyQueueStatus({
                stateDir: fixture.stateDir,
                lockPath: fixture.lockPath,
                holderPath: fixture.holderPath,
                platform: hostPlatform,
                env,
              });
              return (
                status.locked && status.holder?.source === "t3-mcp" && status.waiters.length === 1
              );
            },
            { timeout: 5_000, interval: 25 },
          )
          .toBe(true);

        const midStatus = readHeavyQueueStatus({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env,
        });
        expect(midStatus.locked).toBe(true);
        expect(midStatus.holder?.source).toBe("t3-mcp");
        expect(midStatus.waiters).toHaveLength(1);
        expect(midStatus.waiters[0]?.source).toBe("t3-cli");
        expect(waitingHolderWho).toBe(midStatus.holder?.who);

        NodeFS.writeFileSync(gateFile, "go\n");
        const [resA, resB] = await Promise.all([jobA, jobB]);

        expect(resA.exitCode).toBe(0);
        expect(resB.exitCode).toBe(0);
        expect(resA.waitedMs).toBe(0);
        expect(resB.waitedMs).toBeGreaterThan(0);

        const events = NodeFS.readFileSync(eventsFile, "utf8").trim().split("\n");
        expect(events).toEqual(["A:start", "A:end", "B:start", "B:end"]);

        const afterStatus = readHeavyQueueStatus({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env,
        });
        expect(afterStatus.locked).toBe(false);
        expect(afterStatus.holder).toBeNull();
        expect(afterStatus.waiters).toEqual([]);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(!hasLockTool)(
    "shares mutual exclusion and holder visibility with an external lockf/flock holder",
    async () => {
      const fixture = makeTempFixture("t3-heavy-wt-interop-");
      const lockTool = resolveLockTool(hostPlatform)!;
      try {
        const eventsFile = NodePath.join(fixture.root, "interop.log");
        const gateFile = NodePath.join(fixture.root, "release-wt");
        const env = cleanEnv();

        // Simulate an external lockf/flock process holding the shared lock and writing "<pid> <who>".
        const wtHolderScript = [
          `printf '%s %s\\n' "$$" "demo on feat/x: pnpm test" > "${fixture.holderPath}"`,
          `printf 'WT:start\\n' >> "${eventsFile}"`,
          `while [ ! -f "${gateFile}" ]; do sleep 0.05; done`,
          `printf 'WT:end\\n' >> "${eventsFile}"`,
          `rm -f "${fixture.holderPath}"`,
        ].join("; ");

        const wtChild = NodeChildProcess.spawn(
          lockTool.command,
          [...lockTool.blockArgs(fixture.lockPath), "/bin/sh", "-c", wtHolderScript],
          { env, stdio: "ignore" },
        );

        try {
          await expect
            .poll(
              () => {
                const status = readHeavyQueueStatus({
                  stateDir: fixture.stateDir,
                  lockPath: fixture.lockPath,
                  holderPath: fixture.holderPath,
                  platform: hostPlatform,
                  env,
                });
                return status.locked && status.holder?.who === "demo on feat/x: pnpm test";
              },
              { timeout: 5_000, interval: 25 },
            )
            .toBe(true);

          const statusWhileWtHolds = readHeavyQueueStatus({
            stateDir: fixture.stateDir,
            lockPath: fixture.lockPath,
            holderPath: fixture.holderPath,
            platform: hostPlatform,
            env,
          });
          expect(statusWhileWtHolds.locked).toBe(true);
          expect(statusWhileWtHolds.holder?.source).toBe("external");
          expect(statusWhileWtHolds.holder?.who).toBe("demo on feat/x: pnpm test");
          expect(statusWhileWtHolds.holder?.pid).toBeGreaterThan(0);

          let observedHolder: string | null = null;
          const t3Job = runHeavyJob({
            stateDir: fixture.stateDir,
            lockPath: fixture.lockPath,
            holderPath: fixture.holderPath,
            platform: hostPlatform,
            env,
            cwd: fixture.root,
            source: "t3-cli",
            onWaiting: ({ holder }) => {
              observedHolder = holder?.who ?? null;
            },
            command: [
              process.execPath,
              "-e",
              `require("node:fs").appendFileSync(${JSON.stringify(eventsFile)}, "T3:run\\n")`,
            ],
          });

          await expect
            .poll(() => observedHolder, { timeout: 5_000, interval: 25 })
            .toBe("demo on feat/x: pnpm test");

          NodeFS.writeFileSync(gateFile, "release\n");
          const result = await t3Job;
          expect(result.exitCode).toBe(0);
          expect(result.waitedMs).toBeGreaterThan(0);

          const events = NodeFS.readFileSync(eventsFile, "utf8").trim().split("\n");
          expect(events).toEqual(["WT:start", "WT:end", "T3:run"]);
        } finally {
          wtChild.kill("SIGTERM");
        }
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(!hasLockTool)(
    "refuses to write or read the shared holder file when it is a symlink",
    async () => {
      const fixture = makeTempFixture("t3-heavy-symlink-");
      try {
        const secretFile = NodePath.join(fixture.root, "secret.txt");
        NodeFS.writeFileSync(secretFile, "99999 top-secret-content\n");
        NodeFS.symlinkSync(secretFile, fixture.holderPath);

        const result = await runHeavyJob({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env: cleanEnv(),
          cwd: fixture.root,
          source: "t3-mcp",
          command: [process.execPath, "-e", "console.log('ok')"],
        });

        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe("ok");
        expect(NodeFS.readFileSync(secretFile, "utf8")).toBe("99999 top-secret-content\n");
        expect(NodeFS.lstatSync(fixture.holderPath).isSymbolicLink()).toBe(true);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(!hasLockTool)(
    "skips lock acquisition when HEAVY_JOBS_LOCKED=1 is already set",
    async () => {
      const fixture = makeTempFixture("t3-heavy-reentrant-");
      const lockTool = resolveLockTool(hostPlatform)!;
      try {
        const gateFile = NodePath.join(fixture.root, "release");
        const env = cleanEnv();
        const lockHolder = NodeChildProcess.spawn(
          lockTool.command,
          [
            ...lockTool.blockArgs(fixture.lockPath),
            "/bin/sh",
            "-c",
            `while [ ! -f "${gateFile}" ]; do sleep 0.05; done`,
          ],
          { env, stdio: "ignore" },
        );

        try {
          await expect
            .poll(
              () =>
                readHeavyQueueStatus({
                  stateDir: fixture.stateDir,
                  lockPath: fixture.lockPath,
                  holderPath: fixture.holderPath,
                  platform: hostPlatform,
                  env,
                }).locked,
              { timeout: 5_000, interval: 25 },
            )
            .toBe(true);

          const result = await runHeavyJob({
            stateDir: fixture.stateDir,
            lockPath: fixture.lockPath,
            holderPath: fixture.holderPath,
            platform: hostPlatform,
            env: { ...env, [HEAVY_JOBS_LOCKED_ENV]: "1" },
            cwd: fixture.root,
            source: "t3-mcp",
            command: [process.execPath, "-e", "console.log('nested')"],
          });

          expect(result.exitCode).toBe(0);
          expect(result.stdout.trim()).toBe("nested");
          expect(result.waitedMs).toBe(0);
        } finally {
          NodeFS.writeFileSync(gateFile, "done\n");
          lockHolder.kill("SIGTERM");
        }
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(!hasLockTool)("truncates oversized output and enforces timeoutMs", async () => {
    const fixture = makeTempFixture("t3-heavy-limits-");
    try {
      const env = cleanEnv();
      const big = await runHeavyJob({
        stateDir: fixture.stateDir,
        lockPath: fixture.lockPath,
        holderPath: fixture.holderPath,
        platform: hostPlatform,
        env,
        cwd: fixture.root,
        source: "t3-mcp",
        maxOutputBytes: 256,
        command: [process.execPath, "-e", "process.stdout.write('A'.repeat(2000))"],
      });
      expect(big.exitCode).toBe(0);
      expect(big.truncated).toBe(true);
      expect(big.stdout).toContain("truncated");

      const timedOut = await runHeavyJob({
        stateDir: fixture.stateDir,
        lockPath: fixture.lockPath,
        holderPath: fixture.holderPath,
        platform: hostPlatform,
        env,
        cwd: fixture.root,
        source: "t3-mcp",
        timeoutMs: 250,
        command: [process.execPath, "-e", "setTimeout(() => {}, 10000)"],
      });
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.exitCode).toBe(124);
    } finally {
      fixture.cleanup();
    }
  });

  it.skipIf(!hasLockTool)(
    "stops the child command before releasing the lock on abort in inherit mode",
    async () => {
      const fixture = makeTempFixture("t3-heavy-inherit-abort-");
      try {
        const pidFile = NodePath.join(fixture.root, "child.pid");
        const controller = new AbortController();
        const env = cleanEnv();

        const jobPromise = runHeavyJob({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env,
          cwd: fixture.root,
          source: "t3-cli",
          stdio: "inherit",
          signal: controller.signal,
          command: [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 10000);`,
          ],
        });

        await expect
          .poll(() => NodeFS.existsSync(pidFile), { timeout: 5_000, interval: 25 })
          .toBe(true);
        const childPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        expect(childPid).toBeGreaterThan(0);

        controller.abort();
        const result = await jobPromise;
        expect(result.exitCode).not.toBe(0);

        // Child process must already be gone before the lock was released.
        let childAlive = false;
        try {
          process.kill(childPid, 0);
          childAlive = true;
        } catch {
          childAlive = false;
        }
        expect(childAlive).toBe(false);

        const afterStatus = readHeavyQueueStatus({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env,
        });
        expect(afterStatus.locked).toBe(false);
        expect(afterStatus.holder).toBeNull();
        expect(afterStatus.waiters).toEqual([]);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(!hasLockTool)(
    "strips ELECTRON_RUN_AS_NODE and stays silent when holder file disappears mid-run",
    async () => {
      const fixture = makeTempFixture("t3-heavy-env-strip-");
      try {
        const result = await runHeavyJob({
          stateDir: fixture.stateDir,
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          platform: hostPlatform,
          env: cleanEnv({ ELECTRON_RUN_AS_NODE: "1" }),
          cwd: fixture.root,
          source: "t3-mcp",
          command: [
            process.execPath,
            "-e",
            `
              const fs = require("node:fs");
              try { fs.unlinkSync(${JSON.stringify(fixture.holderPath)}); } catch {}
              process.stdout.write(process.env.ELECTRON_RUN_AS_NODE ?? "unset");
            `,
          ],
        });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe("unset");
        expect(result.stderr).toBe("");
      } finally {
        fixture.cleanup();
      }
    },
  );
});

describe("HeavyQueueService", () => {
  it.effect("refuses status and run when worktreeWorkflowEnabled is off", () =>
    Effect.gen(function* () {
      const service = yield* HeavyQueueService.HeavyQueueService;
      const statusErr = yield* service.status().pipe(Effect.flip);
      assert.equal(statusErr._tag, "HeavyQueueOffError");
      assert.include(statusErr.message, "Settings > Labs > Worktree workflow tools");

      const runErr = yield* service
        .run({ command: [process.execPath, "-e", "console.log('hi')"], cwd: process.cwd() })
        .pipe(Effect.flip);
      assert.equal(runErr._tag, "HeavyQueueOffError");
    }).pipe(
      Effect.provide(
        HeavyQueueService.layer.pipe(
          Layer.provide(ServerSettings.layerTest({ worktreeWorkflowEnabled: false })),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-heavy-service-off-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      ),
    ),
  );
});

describe("t3 run CLI", () => {
  const cliLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

  it.effect("refuses when worktreeWorkflowEnabled is off in settings.json", () =>
    Effect.gen(function* () {
      const fixture = makeTempFixture("t3-run-cli-off-");
      try {
        const err = yield* executeRunCommand({
          queue: "heavy",
          fg: false,
          status: false,
          json: false,
          baseDir: fixture.root,
          command: [process.execPath, "-e", "console.log('nope')"],
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          env: cleanEnv(),
          stdio: "pipe",
        }).pipe(Effect.flip);
        assert.equal(err._tag, "WorktreeWorkflowOffError");
        assert.include(err.message, "Settings > Labs > Worktree workflow tools");

        const statusErr = yield* executeRunCommand({
          queue: "heavy",
          fg: false,
          status: true,
          json: true,
          baseDir: fixture.root,
          command: [],
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          env: cleanEnv(),
        }).pipe(Effect.flip);
        assert.equal(statusErr._tag, "WorktreeWorkflowOffError");
      } finally {
        fixture.cleanup();
      }
    }).pipe(Effect.provide(cliLayer)),
  );

  it.effect("passes flags after -- verbatim and supports offline --status", () =>
    Effect.gen(function* () {
      const fixture = makeTempFixture("t3-run-cli-on-");
      try {
        const derived = yield* ServerConfig.deriveServerPaths(fixture.root, undefined, {
          baseDirIsExplicit: true,
        });
        NodeFS.mkdirSync(NodePath.dirname(derived.settingsPath), { recursive: true });
        NodeFS.writeFileSync(
          derived.settingsPath,
          JSON.stringify({ worktreeWorkflowEnabled: true }),
        );

        const outFile = NodePath.join(fixture.root, "argv.json");
        const scriptFile = NodePath.join(fixture.root, "dump-argv.cjs");
        NodeFS.writeFileSync(
          scriptFile,
          `require("node:fs").writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)));\n`,
        );
        const runParsed = Command.runWith(runCommand, { version: "0.0.0-test" });

        // Set test lock/holder paths via env only around this invocation.
        const restoreEnv = applyTestHeavyEnv(fixture.lockPath, fixture.holderPath);
        try {
          yield* runParsed([
            "--queue",
            "heavy",
            "--base-dir",
            fixture.root,
            "--",
            process.execPath,
            scriptFile,
            "--flag",
            "--fg",
            "--status",
            "-x",
            "--",
            "--extra",
          ]);
        } finally {
          restoreEnv();
        }

        const receivedArgs = JSON.parse(NodeFS.readFileSync(outFile, "utf8")) as Array<string>;
        expect(receivedArgs).toEqual(["--flag", "--fg", "--status", "-x", "--", "--extra"]);

        const statusRes = yield* executeRunCommand({
          queue: "heavy",
          fg: false,
          status: true,
          json: true,
          baseDir: fixture.root,
          command: [],
          lockPath: fixture.lockPath,
          holderPath: fixture.holderPath,
          env: cleanEnv(),
        });
        assert.equal(statusRes.exitCode, 0);
        if ("status" in statusRes) {
          assert.equal(statusRes.status.locked, false);
        }
      } finally {
        fixture.cleanup();
      }
    }).pipe(Effect.provide(cliLayer)),
  );
});
