// oxlint-disable effecttsgo/node-builtin-import -- Exercises git worktrees, local HTTP dev server lifecycle, and real OS lockf/flock concurrency.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  executeScreenshotsAttach,
  executeScreenshotsCapture,
  executeScreenshotsDiff,
  executeScreenshotsDown,
  executeScreenshotsSetup,
  parseCaptureFlags,
  parseFuzzFlag,
  parseScreensFlag,
} from "../cli/screenshots.ts";
import { WorktreeWorkflowOffError } from "../cli/worktreeWorkflowGate.ts";
import { HEAVY_JOBS_LOCKED_ENV, runHeavyJob } from "../heavyQueue/heavyQueueCore.ts";
import {
  buildDirectChromeLaunchArgs,
  captureScreensWithPlaywright,
  findInstalledT3ChromeHeadlessShell,
  MOCK_KEYCHAIN_FLAG,
} from "./browserCapture.ts";
import { readContainerScreenshotsConfig, readScreenshotsConfigForRepo } from "./config.ts";
import { runScreenshotsCapture, runScreenshotsDown, runScreenshotsSetup } from "./runner.ts";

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

function makeRunnerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[HEAVY_JOBS_LOCKED_ENV];
  // Keeps legacy cache migration away from the real ~/.cache/wt-shots.
  env.WT_SHOTS_DIR = makeTempDir("t3-shots-wt-cache-");
  return env;
}

function createTinyDevServerRepo(
  port: number,
  options: { readonly apiPort?: number } = {},
): {
  readonly container: string;
  readonly mainDir: string;
  readonly stateDir: string;
  readonly sha1: string;
  readonly sha2: string;
  readonly sha3: string;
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
    'const fs = require("node:fs");',
    'const http = require("node:http");',
    "const port = Number(process.env.PORT);",
    "const server = http.createServer((_req, res) => {",
    '  res.writeHead(200, { "content-type": "text/plain" });',
    '  res.end("ok");',
    "});",
    'server.listen(port, "127.0.0.1", () => console.log("READY:" + port));',
    'fs.watchFile("app.txt", { interval: 50 }, () => console.log("REBUILT:" + fs.readFileSync("app.txt", "utf8").trim()));',
  ].join("\n");
  NodeFS.writeFileSync(NodePath.join(mainDir, "server.cjs"), serverScript);
  NodeFS.writeFileSync(NodePath.join(mainDir, "app.txt"), "v1\n");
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

  NodeFS.writeFileSync(NodePath.join(mainDir, "app.txt"), "v2\n");
  gitSync(mainDir, ["add", "."]);
  gitSync(mainDir, ["commit", "-m", "change app source"]);
  const sha3 = gitSync(mainDir, ["rev-parse", "HEAD"]);

  const node = JSON.stringify(process.execPath);
  NodeFS.writeFileSync(
    NodePath.join(container, "t3.json"),
    `${JSON.stringify(
      {
        containerLayout: true,
        screenshots: {
          devCommand: `${node} server.cjs`,
          url: `http://127.0.0.1:${port}`,
          readyPattern: `READY:${port}`,
          readyUrl: `http://127.0.0.1:${port}/`,
          readyTimeoutMs: 10_000,
          rebuildPattern: "REBUILT:",
          installCommand: `${node} -e "require('node:fs').appendFileSync(process.env.INSTALL_LOG, 'installed\\n')"`,
          lockfiles: ["pnpm-lock.yaml"],
          env: { PORT: String(port), INSTALL_LOG: installLog },
          screens: [{ name: "home", path: "/" }],
          ...(options.apiPort === undefined
            ? {}
            : {
                servers: [
                  {
                    name: "api",
                    command: `${node} server.cjs`,
                    env: { PORT: String(options.apiPort) },
                    readyPattern: `READY:${options.apiPort}`,
                    watchPaths: ["api"],
                  },
                ],
              }),
        },
      },
      null,
      2,
    )}\n`,
  );

  return { container, mainDir, stateDir, sha1, sha2, sha3, installLog };
}

function readRecordedPid(container: string, file: string): number {
  const record = JSON.parse(
    NodeFS.readFileSync(NodePath.join(container, ".t3-shots", "runner", file), "utf8"),
  ) as { readonly pid: number };
  return record.pid;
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
        const apiPort = yield* Effect.promise(() => getFreePort());
        const repo = createTinyDevServerRepo(port, { apiPort });
        const lockDir = makeTempDir("t3-shots-lock-");
        const lockPath = NodePath.join(lockDir, "heavy.lock");
        const holderPath = NodePath.join(lockDir, "heavy.holder");
        const out1 = NodePath.join(repo.container, ".t3-shots", "tmp", "pass1");
        const out2 = NodePath.join(repo.container, ".t3-shots", "tmp", "pass2");
        const cleanEnv = makeRunnerEnv();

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
        // Initial runner worktree creation must run installCommand once.
        expect(NodeFS.readFileSync(repo.installLog, "utf8").trim().split(/\r?\n/)).toEqual([
          "installed",
        ]);

        // Wait for the queued waiter to finish between pass 1 and pass 2; this proves pass 1
        // actually released the heavy queue lock instead of holding it across passes.
        yield* Effect.promise(() => waiterPromise ?? Promise.resolve());

        // Pass 2 on sha2: the lockfile changed, so install through the heavy queue and restart.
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
        expect(NodeFS.readFileSync(repo.installLog, "utf8").trim().split(/\r?\n/)).toEqual([
          "installed",
          "installed",
        ]);

        // Repeat pass on sha2 should not re-run installCommand when deps-hash matches.
        yield* runScreenshotsCapture({
          sha: repo.sha2,
          outDir: out2,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        });
        expect(NodeFS.readFileSync(repo.installLog, "utf8").trim().split(/\r?\n/)).toEqual([
          "installed",
          "installed",
        ]);

        // A source-only change keeps both servers and waits for the dev server's rebuild line.
        const devPid = readRecordedPid(repo.container, "server.json");
        const apiPid = readRecordedPid(repo.container, "server-api.json");
        yield* runScreenshotsCapture({
          sha: repo.sha3,
          outDir: out2,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        });
        expect(readRecordedPid(repo.container, "server.json")).toBe(devPid);
        expect(readRecordedPid(repo.container, "server-api.json")).toBe(apiPid);
        expect(
          NodeFS.readFileSync(
            NodePath.join(repo.container, ".t3-shots", "runner", "server.log"),
            "utf8",
          ),
        ).toContain("REBUILT:v2");
        expect(NodeFS.readFileSync(repo.installLog, "utf8").trim().split(/\r?\n/)).toHaveLength(2);

        // A changed server spec (here its env) restarts it even without a lockfile change.
        const configPath = NodePath.join(repo.container, "t3.json");
        const file = JSON.parse(NodeFS.readFileSync(configPath, "utf8"));
        file.screenshots.env.SHOTS_MARKER = "1";
        NodeFS.writeFileSync(configPath, JSON.stringify(file));
        yield* runScreenshotsCapture({
          sha: repo.sha3,
          outDir: out2,
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        });
        expect(readRecordedPid(repo.container, "server.json")).not.toBe(devPid);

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

        // Verify down stops every recorded server and clears their records.
        const down = yield* runScreenshotsDown({
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
        });
        expect(down.stopped).toBe(true);
        expect(down.pids).toHaveLength(2);
        for (const file of ["server.json", "server-api.json"]) {
          expect(
            NodeFS.existsSync(NodePath.join(repo.container, ".t3-shots", "runner", file)),
          ).toBe(false);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("screenshots setup", () => {
  it.effect("moves legacy wt caches and writes only a fully valid screenshots block", () =>
    Effect.gen(function* () {
      const root = makeTempDir("t3-shots-setup-");
      const container = NodePath.join(root, "shop");
      const mainDir = NodePath.join(container, "main");
      NodeFS.mkdirSync(mainDir, { recursive: true });
      gitSync(mainDir, ["init", "-b", "main"]);
      NodeFS.writeFileSync(
        NodePath.join(container, "t3.json"),
        `${JSON.stringify({ containerLayout: true, projectBoard: "org/1" })}\n`,
      );
      const writeFile = (filePath: string, contents: string) => {
        NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
        NodeFS.writeFileSync(filePath, contents);
      };
      writeFile(NodePath.join(container, ".wt"), "[wt]\n\tname = shop\n");
      writeFile(NodePath.join(container, ".wt-shots", "abc1234", "home.png"), "container");
      writeFile(NodePath.join(container, ".wt-shots", "runner", "up.sh"), "#!/bin/sh\n");
      writeFile(NodePath.join(container, ".wt-shots", "tmp", "run.wt", "a.png"), "wt run");
      writeFile(NodePath.join(container, ".t3-shots", "tmp", "run.t3", "a.png"), "t3 run");
      const wtShotsDir = makeTempDir("t3-shots-wt-home-");
      writeFile(NodePath.join(wtShotsDir, "shop", "def5678", "home.png"), "home");
      writeFile(NodePath.join(wtShotsDir, "shop", "abc1234", "home.png"), "home duplicate");
      const env = { ...process.env, WT_SHOTS_DIR: wtShotsDir };
      const stateDir = NodePath.join(root, "state");

      const first = yield* runScreenshotsSetup({ stateDir, cwd: mainDir, env });
      expect(first.configured).toBe(false);
      const cache = NodePath.join(container, ".t3-shots");
      expect(NodeFS.readFileSync(NodePath.join(cache, "abc1234", "home.png"), "utf8")).toBe(
        "container",
      );
      expect(NodeFS.existsSync(NodePath.join(cache, "wt-runner", "up.sh"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(cache, "def5678", "home.png"))).toBe(true);
      expect(NodeFS.readdirSync(NodePath.join(cache, "tmp")).toSorted()).toEqual([
        "run.t3",
        "run.wt",
      ]);
      expect(NodeFS.existsSync(NodePath.join(container, ".wt-shots"))).toBe(false);
      // The home cache's copy of abc1234 collides, so it stays where it was.
      expect(NodeFS.readdirSync(NodePath.join(wtShotsDir, "shop"))).toEqual(["abc1234"]);

      // A wt runner whose dev server still runs may be mid-capture, so its folder stays put.
      writeFile(NodePath.join(container, ".wt-shots", "runner", "web.pid"), `${process.pid}\n`);
      writeFile(NodePath.join(container, ".wt-shots", "fed4321", "home.png"), "live");
      const live = yield* runScreenshotsSetup({ stateDir, cwd: mainDir, env });
      expect(live.lines.some((line) => line.includes("still run"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(container, ".wt-shots", "fed4321"))).toBe(true);

      const badFile = NodePath.join(root, "bad.json");
      NodeFS.writeFileSync(
        badFile,
        JSON.stringify({
          devCommand: "pnpm dev",
          url: "http://127.0.0.1:3740",
          screens: [{ name: "cart", steps: [{ click: "#add" }, { tap: "#pay" }] }],
        }),
      );
      const rejected = yield* runScreenshotsSetup({
        stateDir,
        cwd: mainDir,
        env,
        configFile: badFile,
      }).pipe(Effect.flip);
      expect(rejected.message).toContain("screens[0].steps");

      const goodFile = NodePath.join(root, "good.json");
      const block = {
        devCommand: "pnpm dev --port 3740",
        url: "http://127.0.0.1:3740",
        servers: [{ name: "api", command: "pnpm api", readyUrl: "http://127.0.0.1:3741/health" }],
        screens: [
          {
            name: "cart-error",
            path: "/cart",
            query: { colorway: "golf" },
            steps: [
              { fill: "#email", value: "bad" },
              { press: "Enter" },
              { waitForSelector: ".error" },
            ],
          },
        ],
      };
      NodeFS.writeFileSync(goodFile, JSON.stringify(block));
      const written = yield* runScreenshotsSetup({
        stateDir,
        cwd: mainDir,
        env,
        configFile: goodFile,
      });
      expect(written.wrote).toBe(true);
      expect(JSON.parse(NodeFS.readFileSync(NodePath.join(container, "t3.json"), "utf8"))).toEqual({
        containerLayout: true,
        projectBoard: "org/1",
        screenshots: block,
      });
      expect(NodeFS.existsSync(NodePath.join(mainDir, "t3.json"))).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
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

      const setupErr = yield* executeScreenshotsSetup({
        baseDir,
      }).pipe(Effect.flip);
      expect(setupErr).toBeInstanceOf(WorktreeWorkflowOffError);
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("screenshots runner safety guards and CLI flag validation", () => {
  it("validates --fuzz and --screens flags and rejects empty screen lists", async () => {
    expect(parseFuzzFlag("0")).toBe(0);
    expect(parseFuzzFlag("3")).toBe(3);
    expect(parseFuzzFlag("100")).toBe(100);
    for (const bad of ["", "   ", "3%", "-1", "101", "NaN"]) {
      expect(() => parseFuzzFlag(bad)).toThrow(
        new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
    }

    expect(parseCaptureFlags(["colorway=golf", "next=/a?b=c"])).toEqual({
      colorway: "golf",
      next: "/a?b=c",
    });
    for (const bad of ["colorway", "=golf"]) {
      expect(() => parseCaptureFlags([bad])).toThrow(/invalid --flag/);
    }

    expect(parseScreensFlag("home, settings")).toEqual(["home", "settings"]);
    for (const bad of ["", " , ", "home,", ",home"]) {
      expect(() => parseScreensFlag(bad)).toThrow(/invalid --screens/);
    }

    await expect(
      captureScreensWithPlaywright({
        baseUrl: "http://127.0.0.1:1",
        outDir: makeTempDir("t3-shots-empty-screens-"),
        screens: [{ name: "home" }],
        onlyScreens: [],
        platform: "darwin",
        architecture: "arm64",
      }),
    ).rejects.toThrow(/At least one non-empty screen name/);
  });

  it("selects only the matching platform and highest numeric version for chrome-headless-shell", () => {
    const baseDir = makeTempDir("t3-shots-chrome-shell-");
    const toolsRoot = NodePath.join(baseDir, "tools", "chrome-headless-shell");
    const makeBin = (platformDir: string, version: string, executable: boolean) => {
      const binPath = NodePath.join(toolsRoot, platformDir, version, "chrome-headless-shell");
      NodeFS.mkdirSync(NodePath.dirname(binPath), { recursive: true });
      NodeFS.writeFileSync(binPath, "#!/bin/sh\n");
      NodeFS.chmodSync(binPath, executable ? 0o755 : 0o644);
      return binPath;
    };

    makeBin("linux64", "200.0.0.0", true);
    makeBin("mac-arm64", ".staging-999", true);
    makeBin("mac-arm64", "144.0.99.0", true);
    const highest = makeBin("mac-arm64", "144.0.100.0", true);
    makeBin("mac-arm64", "145.0.0.0", false);

    expect(findInstalledT3ChromeHeadlessShell(baseDir, "darwin", "arm64")).toBe(highest);
    expect(findInstalledT3ChromeHeadlessShell(baseDir, "darwin", "x64")).toBeNull();
  });

  it.live(
    "ignores stale server.json when PID identity does not match an unrelated live process",
    () =>
      Effect.gen(function* () {
        const port = yield* Effect.promise(() => getFreePort());
        const repo = createTinyDevServerRepo(port);
        const runnerDir = NodePath.join(repo.container, ".t3-shots", "runner");
        NodeFS.mkdirSync(runnerDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(runnerDir, "server.json"),
          JSON.stringify({
            pid: process.pid,
            pgid: process.pid,
            lstart: "Thu Jan  1 00:00:00 1970",
            detached: true,
            sha: repo.sha1,
            url: `http://127.0.0.1:${port}`,
            worktreePath: repo.mainDir,
            startedAt: "1970-01-01T00:00:00.000Z",
          }),
        );

        const down = yield* runScreenshotsDown({
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
        });
        expect(down.stopped).toBe(false);
        expect(down.pid).toBeNull();
        expect(NodeFS.existsSync(NodePath.join(runnerDir, "server.json"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "does not hijack wt-fix-shots-runner and refuses a shots-runner worktree on a user branch",
    () =>
      Effect.gen(function* () {
        const port = yield* Effect.promise(() => getFreePort());
        const repo = createTinyDevServerRepo(port);
        const lockDir = makeTempDir("t3-shots-guard-lock-");
        const lockPath = NodePath.join(lockDir, "heavy.lock");
        const holderPath = NodePath.join(lockDir, "heavy.holder");
        const userWorktree = NodePath.join(repo.container, "worktrees", "wt-fix-shots-runner");
        NodeFS.mkdirSync(NodePath.dirname(userWorktree), { recursive: true });
        gitSync(repo.mainDir, [
          "worktree",
          "add",
          "-b",
          "wt/fix-shots-runner",
          userWorktree,
          repo.sha1,
        ]);

        const cleanEnv = makeRunnerEnv();
        yield* Effect.addFinalizer(() =>
          runScreenshotsDown({ stateDir: repo.stateDir, cwd: repo.mainDir, env: cleanEnv }).pipe(
            Effect.ignore,
          ),
        );

        const result = yield* runScreenshotsCapture({
          sha: repo.sha2,
          outDir: NodePath.join(repo.container, ".t3-shots", "tmp", "guard"),
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        });
        expect(NodePath.basename(result.worktreePath)).toBe("shots-runner");
        expect(gitSync(userWorktree, ["symbolic-ref", "--short", "HEAD"])).toBe(
          "wt/fix-shots-runner",
        );

        // Checking out a non-runner named branch in shots-runner must be refused.
        gitSync(result.worktreePath, ["checkout", "-b", "feat/unrelated"]);
        const err = yield* runScreenshotsCapture({
          sha: repo.sha1,
          outDir: NodePath.join(repo.container, ".t3-shots", "tmp", "guard2"),
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        }).pipe(Effect.flip);
        expect(err.message).toContain("Refusing to detach a non-runner branch");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails before spawning when another server already listens on the configured runner port",
    () =>
      Effect.gen(function* () {
        const port = yield* Effect.promise(() => getFreePort());
        const repo = createTinyDevServerRepo(port);
        const lockDir = makeTempDir("t3-shots-port-lock-");
        const lockPath = NodePath.join(lockDir, "heavy.lock");
        const holderPath = NodePath.join(lockDir, "heavy.holder");
        const cleanEnv = makeRunnerEnv();

        const sockets = new Set<NodeNet.Socket>();
        const blocker = yield* Effect.promise(
          () =>
            new Promise<NodeNet.Server>((resolve, reject) => {
              const srv = NodeNet.createServer((socket) => {
                sockets.add(socket);
                socket.on("close", () => sockets.delete(socket));
                socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nhi");
              });
              srv.listen(port, "127.0.0.1", () => resolve(srv));
              srv.on("error", reject);
            }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                for (const socket of sockets) socket.destroy();
                blocker.close(() => resolve());
              }),
          ),
        );

        const err = yield* runScreenshotsCapture({
          sha: repo.sha1,
          outDir: NodePath.join(repo.container, ".t3-shots", "tmp", "port-in-use"),
          stateDir: repo.stateDir,
          cwd: repo.mainDir,
          env: cleanEnv,
          lockPath,
          holderPath,
          capturePassOverride: async () => [],
        }).pipe(Effect.flip);
        expect(err.message).toContain("port is already in use");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
