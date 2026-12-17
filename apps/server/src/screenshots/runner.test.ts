// @effect-diagnostics nodeBuiltinImport:off -- Exercises git worktrees, local HTTP dev server lifecycle, and real OS lockf/flock concurrency.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  executeScreenshotsAttach,
  executeScreenshotsCapture,
  executeScreenshotsDiff,
  executeScreenshotsDown,
} from "../cli/screenshots.ts";
import { WorktreeWorkflowOffError } from "../cli/worktreeWorkflowGate.ts";
import { HEAVY_JOBS_LOCKED_ENV, runHeavyJob } from "../heavyQueue/heavyQueueCore.ts";
import { buildDirectChromeLaunchArgs, MOCK_KEYCHAIN_FLAG } from "./browserCapture.ts";
import { readContainerScreenshotsConfig, readScreenshotsConfigForRepo } from "./config.ts";
import { runScreenshotsCapture, runScreenshotsDown } from "./runner.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function gitSync(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Could not allocate free port")));
      }
    });
    server.on("error", reject);
  });
}

function createTinyDevServerRepo(port: number): {
  readonly container: string;
  readonly mainDir: string;
  readonly stateDir: string;
  readonly sha1: string;
  readonly sha2: string;
  readonly installLog: string;
} {
  const root = makeTempDir("t3-shots-runner-repo-");
  const container = NodePath.join(root, "repo");
  const mainDir = NodePath.join(container, "main");
  const stateDir = NodePath.join(root, "state");
  const installLog = NodePath.join(root, "installs.log");
  NodeFS.mkdirSync(mainDir, { recursive: true });
  NodeFS.mkdirSync(stateDir, { recursive: true });

  gitSync(mainDir, ["init", "-b", "main"]);
  gitSync(mainDir, ["config", "user.email", "shots@example.test"]);
  gitSync(mainDir, ["config", "user.name", "Shots Test"]);

  const serverScript = [
    'const http = require("node:http");',
    "const port = Number(process.env.PORT);",
    "const server = http.createServer((_req, res) => {",
    '  res.writeHead(200, { "content-type": "text/plain" });',
    '  res.end("ok");',
    "});",
    'server.listen(port, "127.0.0.1", () => console.log("READY:" + port));',
  ].join("\n");
  NodeFS.writeFileSync(NodePath.join(mainDir, "server.cjs"), serverScript);
  NodeFS.writeFileSync(NodePath.join(mainDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  gitSync(mainDir, ["add", "."]);
  gitSync(mainDir, ["commit", "-m", "initial"]);
  const sha1 = gitSync(mainDir, ["rev-parse", "HEAD"]);

  NodeFS.writeFileSync(
    NodePath.join(mainDir, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\n# updated\n",
  );
  gitSync(mainDir, ["add", "."]);
  gitSync(mainDir, ["commit", "-m", "update lockfile"]);
  const sha2 = gitSync(mainDir, ["rev-parse", "HEAD"]);

  NodeFS.writeFileSync(
    NodePath.join(container, "t3.json"),
    `${JSON.stringify(
      {
        containerLayout: true,
        screenshots: {
          devCommand: `${JSON.stringify(process.execPath)} server.cjs`,
          url: `http://127.0.0.1:${port}`,
          readyPattern: `READY:${port}`,
          readyUrl: `http://127.0.0.1:${port}/`,
          readyTimeoutMs: 10_000,
          installCommand: `${JSON.stringify(process.execPath)} -e "require('node:fs').appendFileSync(process.env.INSTALL_LOG, 'installed\\n')"`,
          lockfiles: ["pnpm-lock.yaml"],
          env: { PORT: String(port), INSTALL_LOG: installLog },
          screens: [{ name: "home", path: "/" }],
        },
      },
      null,
      2,
    )}\n`,
  );

  return { container, mainDir, stateDir, sha1, sha2, installLog };
}

describe("buildDirectChromeLaunchArgs", () => {
  it("always includes --use-mock-keychain", () => {
    expect(buildDirectChromeLaunchArgs()).toContain(MOCK_KEYCHAIN_FLAG);
    expect(buildDirectChromeLaunchArgs({ headless: false })).toContain(MOCK_KEYCHAIN_FLAG);
    expect(
      buildDirectChromeLaunchArgs({
        userDataDir: "/tmp/profile",
        remoteDebuggingPort: 9222,
        extraArgs: ["--window-size=1280,800", MOCK_KEYCHAIN_FLAG],
      }),
    ).toEqual(
      expect.arrayContaining([
        MOCK_KEYCHAIN_FLAG,
        "--user-data-dir=/tmp/profile",
        "--remote-debugging-port=9222",
        "--window-size=1280,800",
      ]),
    );
    const args = buildDirectChromeLaunchArgs({ extraArgs: [MOCK_KEYCHAIN_FLAG] });
    expect(args.filter((flag) => flag === MOCK_KEYCHAIN_FLAG)).toHaveLength(1);
  });
});

describe("screenshots config boundary", () => {
  it.effect("reads <container>/t3.json outside a git worktree and refuses t3.json inside one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = makeTempDir("t3-shots-cfg-");
      const stateDir = NodePath.join(root, "state");

      // Valid container outside any git worktree.
      const container = NodePath.join(root, "valid-repo");
      const mainDir = NodePath.join(container, "main");
      NodeFS.mkdirSync(NodePath.join(mainDir, ".git"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(container, "t3.json"),
        JSON.stringify({
          containerLayout: true,
          screenshots: {
            devCommand: "pnpm dev",
            url: "http://localhost:3740",
            unknownKey: "ignored",
          },
        }),
      );
      const ok = yield* readScreenshotsConfigForRepo(fs, path, {
        gitCommonDir: NodePath.join(mainDir, ".git"),
        stateDir,
      });
      expect(ok?.refusedInsideWorkTree).toBe(false);
      expect(ok?.config?.devCommand).toBe("pnpm dev");
      expect(ok?.cacheDir).toBe(NodePath.join(container, ".t3-shots"));

      // Committed t3.json inside a non-container git repo is refused and uses fallback cache.
      const plainRepo = NodePath.join(root, "plain-repo");
      NodeFS.mkdirSync(NodePath.join(plainRepo, ".git"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(plainRepo, "t3.json"),
        JSON.stringify({ screenshots: { devCommand: "evil", url: "http://localhost:1" } }),
      );
      const committed = yield* readScreenshotsConfigForRepo(fs, path, {
        gitCommonDir: NodePath.join(plainRepo, ".git"),
        stateDir,
      });
      expect(committed?.config).toBeNull();
      expect(committed?.refusedInsideWorkTree).toBe(true);
      expect(committed?.cacheDir.startsWith(NodePath.join(stateDir, "screenshots"))).toBe(true);

      // Container nested inside a parent git worktree is refused.
      const parentGit = NodePath.join(root, "nested-parent");
      const nestedMain = NodePath.join(parentGit, "main");
      NodeFS.mkdirSync(NodePath.join(parentGit, ".git"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(nestedMain, ".git"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(parentGit, "t3.json"),
        JSON.stringify({ screenshots: { devCommand: "evil", url: "http://localhost:1" } }),
      );
      const nested = yield* readScreenshotsConfigForRepo(fs, path, {
        gitCommonDir: NodePath.join(nestedMain, ".git"),
        stateDir,
      });
      expect(nested?.config).toBeNull();
      expect(nested?.refusedInsideWorkTree).toBe(true);

      const direct = yield* readContainerScreenshotsConfig(fs, path, parentGit);
      expect(direct.config).toBeNull();
      expect(direct.refusedInsideWorkTree).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("screenshots runner lifecycle and per-pass heavy queue locking", () => {
  it.live(
    "acquires heavy lock only per capture pass so another waiter runs between passes, and enforces clean/HEAD guards",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const port = yield* Effect.promise(() => getFreePort());
        const repo = createTinyDevServerRepo(port);
        const lockDir = makeTempDir("t3-shots-lock-");
        const lockPath = NodePath.join(lockDir, "heavy.lock");
        const holderPath = NodePath.join(lockDir, "heavy.holder");
        const out1 = NodePath.join(repo.container, ".t3-shots", "tmp", "pass1");
        const out2 = NodePath.join(repo.container, ".t3-shots", "tmp", "pass2");
        const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
        delete cleanEnv[HEAVY_JOBS_LOCKED_ENV];

        yield* Effect.addFinalizer(() =>
          runScreenshotsDown({ stateDir: repo.stateDir, cwd: repo.mainDir, env: cleanEnv }).pipe(
            Effect.ignore,
          ),
        );

        const timeline: Array<string> = [];
        let waiterPromise: Promise<unknown> | undefined;

        // Pass 1: while inside the capture pass lock, enqueue an external heavy job waiter.
        // The waiter MUST block until pass 1 exits, then run BEFORE pass 2 acquires the lock.
        const first = yield* runScreenshotsCapture({
          sha: repo.sha1,
          outDir: out1,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => {
            timeline.push("pass1:start");
            let resolveQueued!: () => void;
            const waiterQueued = new Promise<void>((resolve) => {
              resolveQueued = resolve;
            });
            waiterPromise = runHeavyJob({
              stateDir: repo.stateDir,
              lockPath,
              holderPath,
              env: cleanEnv,
              platform,
              command: [process.execPath, "-e", "console.log('waiter-done')"],
              cwd: repo.mainDir,
              source: "t3-cli",
              foreground: true,
              stdio: "pipe",
              onWaiting: () => {
                timeline.push("waiter:queued");
                resolveQueued();
              },
            }).then((res) => {
              timeline.push("waiter:done");
              return res;
            });
            await waiterQueued;
            timeline.push("pass1:end");
            return [];
          },
        });
        expect(first.sha).toBe(repo.sha1);

        // Wait for the queued waiter to finish between pass 1 and pass 2; this proves pass 1
        // actually released the heavy queue lock instead of holding it across passes.
        yield* Effect.promise(() => waiterPromise ?? Promise.resolve());

        // Pass 2 on sha2 (triggers lockfile change -> installCommand outside the lock, server restart, then pass 2 lock).
        const second = yield* runScreenshotsCapture({
          sha: repo.sha2,
          outDir: out2,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => {
            timeline.push("pass2:start");
            timeline.push("pass2:end");
            return [];
          },
        });

        expect(second.sha).toBe(repo.sha2);
        expect(timeline).toEqual([
          "pass1:start",
          "waiter:queued",
          "pass1:end",
          "waiter:done",
          "pass2:start",
          "pass2:end",
        ]);
        expect(NodeFS.readFileSync(repo.installLog, "utf8").trim()).toBe("installed");

        // Verify HEAD-moved-during-capture check fails cleanly.
        const movedError = yield* runScreenshotsCapture({
          sha: repo.sha2,
          outDir: out2,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async ({ worktreePath }) => {
            gitSync(worktreePath, ["switch", "-q", "--detach", repo.sha1]);
            return [];
          },
        }).pipe(Effect.flip);
        expect(movedError.message).toContain("HEAD moved during capture");

        // Verify dirty-before-capture check fails cleanly.
        NodeFS.writeFileSync(NodePath.join(second.worktreePath, "dirty.txt"), "untracked\n");
        const dirtyError = yield* runScreenshotsCapture({
          sha: repo.sha2,
          outDir: out2,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        }).pipe(Effect.flip);
        expect(dirtyError.message).toContain("has local changes");
        NodeFS.unlinkSync(NodePath.join(second.worktreePath, "dirty.txt"));

        // Verify down stops the recorded dev server PID and clears server.json.
        const down = yield* runScreenshotsDown({
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
        });
        expect(down.stopped).toBe(true);
        expect(down.pid).toBeGreaterThan(0);
        expect(
          NodeFS.existsSync(NodePath.join(repo.container, ".t3-shots", "runner", "server.json")),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("t3 screenshots CLI gate", () => {
  it.effect("refuses every subcommand when worktreeWorkflowEnabled is false", () =>
    Effect.gen(function* () {
      const baseDir = makeTempDir("t3-shots-gate-");
      NodeFS.writeFileSync(
        NodePath.join(baseDir, "settings.json"),
        JSON.stringify({ worktreeWorkflowEnabled: false }),
      );

      const captureErr = yield* executeScreenshotsCapture({
        sha: "HEAD",
        out: NodePath.join(baseDir, "out"),
        baseDir,
      }).pipe(Effect.flip);
      expect(captureErr).toBeInstanceOf(WorktreeWorkflowOffError);

      const diffErr = yield* executeScreenshotsDiff({
        beforeDir: NodePath.join(baseDir, "before"),
        afterDir: NodePath.join(baseDir, "after"),
        outDir: NodePath.join(baseDir, "out"),
        baseDir,
      }).pipe(Effect.flip);
      expect(diffErr).toBeInstanceOf(WorktreeWorkflowOffError);

      const attachErr = yield* executeScreenshotsAttach({
        prUrl: "https://github.com/org/repo/pull/1",
        dir: baseDir,
        baseDir,
      }).pipe(Effect.flip);
      expect(attachErr).toBeInstanceOf(WorktreeWorkflowOffError);

      const downErr = yield* executeScreenshotsDown({
        baseDir,
      }).pipe(Effect.flip);
      expect(downErr).toBeInstanceOf(WorktreeWorkflowOffError);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
