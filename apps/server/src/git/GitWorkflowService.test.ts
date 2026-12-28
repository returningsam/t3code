import { assert, describe, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import { VcsRepositoryDetectionError } from "@t3tools/contracts/vcs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

function layer(input: {
  readonly detect: VcsDriverRegistry.VcsDriverRegistry["Service"]["detect"];
  readonly nestedRepositories?: ReadonlyArray<string>;
  readonly readNestedChangeTotals?: GitVcsDriver.GitVcsDriver["Service"]["readNestedChangeTotals"];
}) {
  return GitWorkflowService.layer.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        detect: input.detect,
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        findNestedRepositories: () => Effect.succeed(input.nestedRepositories ?? []),
        readNestedChangeTotals:
          input.readNestedChangeTotals ??
          (() => Effect.succeed({ totals: { insertions: 0, deletions: 0 }, repositories: [] })),
      }),
    ),
    Layer.provide(
      Layer.mock(GitManager.GitManager)({
        invalidateLocalStatus: () => Effect.void,
        invalidateStatus: () => Effect.void,
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
}

// A folder whose only changed repository is `main`.
const mainChanges = (insertions: number, deletions: number) => ({
  totals: { insertions, deletions },
  repositories: [{ path: "main", totals: { insertions, deletions } }],
});

// Each read of the nested totals reports its call number, and totals that count the calls.
const countedNestedChangeTotals = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<number>();
  let count = 0;
  const read: GitVcsDriver.GitVcsDriver["Service"]["readNestedChangeTotals"] = () =>
    Effect.sync(() => ++count).pipe(
      Effect.tap((call) => Queue.offer(calls, call)),
      Effect.map((call) => mainChanges(call, 0)),
    );
  return { calls, read };
});

describe("GitWorkflowService", () => {
  it.effect("reports a non-Git VCS repository as not a Git repository", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const repositoryRoot = yield* workflow.repositoryRoot("/jj-repo");

      assert.equal(repositoryRoot, null);
    }).pipe(
      Effect.provide(
        layer({
          detect: () =>
            Effect.succeed({
              kind: "jj",
              repository: {
                kind: "jj",
                rootPath: "/jj-repo",
                metadataPath: "/jj-repo/.jj",
                freshness: {
                  source: "live-local",
                  observedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                  expiresAt: Option.none(),
                },
              },
              driver: {} as VcsDriverRegistry.VcsDriverHandle["driver"],
            }),
        }),
      ),
    ),
  );

  it.effect("returns an empty local status when no VCS repository is detected", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const status = yield* workflow.localStatus({ cwd: "/not-a-repo" });

      assert.deepStrictEqual(status, {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("returns an empty full status when no VCS repository is detected", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const status = yield* workflow.status({ cwd: "/not-a-repo" });

      assert.deepStrictEqual(status, {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("reports nested repositories below a folder that is not a repository", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const local = yield* workflow.localStatus({ cwd: "/checkouts" });
      const full = yield* workflow.status({ cwd: "/checkouts" });

      assert.isFalse(local.isRepo);
      assert.isTrue(local.hasNestedRepositories);
      assert.isTrue(full.hasNestedRepositories);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
          nestedRepositories: ["main", "worktrees/wt-a"],
        }),
      ),
    ),
  );

  it.effect("reuses the totals of nested repositories' edits across status reads", () => {
    const readNestedChangeTotals = vi.fn((cwd: string, repositories: ReadonlyArray<string>) =>
      Effect.succeed(mainChanges(cwd.length, repositories.length)),
    );
    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const local = yield* workflow.localStatus({ cwd: "/checkouts" });
      const full = yield* workflow.status({ cwd: "/checkouts" });

      const expected = { baseRef: null, insertions: "/checkouts".length, deletions: 2 };
      assert.deepStrictEqual(local.branchChanges, expected);
      assert.deepStrictEqual(full.branchChanges, expected);
      assert.equal(readNestedChangeTotals.mock.calls.length, 1);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
          nestedRepositories: ["main", "worktrees/wt-a"],
          readNestedChangeTotals,
        }),
      ),
    );
  });

  it.effect("reports every changed nested repository in order beside the read ones' sum", () => {
    const repositories = [
      { path: "worktrees/wt-a", totals: { insertions: 3, deletions: 1 } },
      { path: "main", totals: { insertions: 2, deletions: 0 } },
      { path: "worktrees/wt-past-the-limit", totals: null },
    ];
    const readNestedChangeTotals = vi.fn(() =>
      Effect.succeed({ totals: { insertions: 5, deletions: 1 }, repositories }),
    );
    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const local = yield* workflow.localStatus({ cwd: "/checkouts" });
      const full = yield* workflow.status({ cwd: "/checkouts" });

      assert.deepStrictEqual(local.nestedRepositoryChanges, repositories);
      assert.deepStrictEqual(full.nestedRepositoryChanges, repositories);
      assert.deepStrictEqual(local.branchChanges, { baseRef: null, insertions: 5, deletions: 1 });
      assert.equal(readNestedChangeTotals.mock.calls.length, 1);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
          nestedRepositories: ["main", "worktrees/wt-a"],
          readNestedChangeTotals,
        }),
      ),
    );
  });

  it.effect("keeps a nested repository too large to count but leaves out the sum", () => {
    const repositories = [
      { path: "main", totals: null },
      { path: "worktrees/wt-a", totals: { insertions: 3, deletions: 1 } },
    ];
    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const local = yield* workflow.localStatus({ cwd: "/checkouts" });

      assert.deepStrictEqual(local.nestedRepositoryChanges, repositories);
      assert.isUndefined(local.branchChanges);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
          nestedRepositories: ["main", "worktrees/wt-a"],
          readNestedChangeTotals: () => Effect.succeed({ totals: null, repositories }),
        }),
      ),
    );
  });

  it.effect("reads nested totals again after a status refresh invalidates them", () =>
    Effect.gen(function* () {
      const totals = yield* countedNestedChangeTotals;
      yield* Effect.gen(function* () {
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const first = yield* workflow.localStatus({ cwd: "/checkouts" });
        yield* workflow.invalidateLocalStatus("/checkouts");
        const second = yield* workflow.localStatus({ cwd: "/checkouts" });

        assert.deepStrictEqual(first.branchChanges, { baseRef: null, insertions: 1, deletions: 0 });
        assert.deepStrictEqual(second.branchChanges, {
          baseRef: null,
          insertions: 2,
          deletions: 0,
        });
        assert.deepStrictEqual(second.nestedRepositoryChanges, [
          { path: "main", totals: { insertions: 2, deletions: 0 } },
        ]);
        assert.deepStrictEqual(
          [yield* Queue.take(totals.calls), yield* Queue.take(totals.calls)],
          [1, 2],
        );
      }).pipe(
        Effect.provide(
          layer({
            detect: () => Effect.succeed(null),
            nestedRepositories: ["main"],
            readNestedChangeTotals: totals.read,
          }),
        ),
      );
    }),
  );

  it.effect("shows the last nested totals while a refreshed read outlasts the wait", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      let calls = 0;
      const readNestedChangeTotals = vi.fn(() => {
        calls += 1;
        return calls === 1
          ? Effect.succeed(mainChanges(1, 0))
          : Deferred.await(gate).pipe(Effect.as(mainChanges(2, 0)));
      });
      yield* Effect.gen(function* () {
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const first = yield* workflow.localStatus({ cwd: "/checkouts" });
        yield* workflow.invalidateLocalStatus("/checkouts");
        const slow = yield* workflow.localStatus({ cwd: "/checkouts" }).pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(2));
        const second = yield* Fiber.join(slow);

        assert.deepStrictEqual(second.branchChanges, first.branchChanges);
        assert.deepStrictEqual(second.nestedRepositoryChanges, first.nestedRepositoryChanges);
      }).pipe(
        Effect.provide(
          layer({
            detect: () => Effect.succeed(null),
            nestedRepositories: ["main"],
            readNestedChangeTotals,
          }),
        ),
      );
    }),
  );

  it.effect("reads nested totals again once they expire", () =>
    Effect.gen(function* () {
      const totals = yield* countedNestedChangeTotals;
      yield* Effect.gen(function* () {
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        yield* workflow.localStatus({ cwd: "/checkouts" });
        yield* TestClock.adjust(Duration.seconds(30));
        yield* workflow.localStatus({ cwd: "/checkouts" });

        assert.deepStrictEqual(
          [yield* Queue.take(totals.calls), yield* Queue.take(totals.calls)],
          [1, 2],
        );
      }).pipe(
        Effect.provide(
          layer({
            detect: () => Effect.succeed(null),
            nestedRepositories: ["main"],
            readNestedChangeTotals: totals.read,
          }),
        ),
      );
    }),
  );

  it.effect("keeps reading nested totals that outlast a status read", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const readNestedChangeTotals = vi.fn(() =>
        Deferred.await(gate).pipe(Effect.as(mainChanges(3, 1))),
      );
      yield* Effect.gen(function* () {
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const early = yield* workflow.localStatus({ cwd: "/checkouts" }).pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(2));
        const first = yield* Fiber.join(early);
        const late = yield* workflow.localStatus({ cwd: "/checkouts" }).pipe(Effect.forkChild);
        yield* Deferred.succeed(gate, undefined);
        const second = yield* Fiber.join(late);

        assert.isTrue(first.hasNestedRepositories);
        assert.isUndefined(first.branchChanges);
        assert.isUndefined(first.nestedRepositoryChanges);
        assert.deepStrictEqual(second.branchChanges, {
          baseRef: null,
          insertions: 3,
          deletions: 1,
        });
        assert.equal(readNestedChangeTotals.mock.calls.length, 1);
      }).pipe(
        Effect.provide(
          layer({
            detect: () => Effect.succeed(null),
            nestedRepositories: ["main"],
            readNestedChangeTotals,
          }),
        ),
      );
    }),
  );

  it.effect("does not call GitManager status methods when no VCS repository is detected", () => {
    const localStatus = vi.fn();
    const remoteStatus = vi.fn();
    const status = vi.fn();

    const layerTest = GitWorkflowService.layer.pipe(
      Layer.provide(
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
          detect: () => Effect.succeed(null),
        }),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          findNestedRepositories: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(
        Layer.mock(GitManager.GitManager)({
          localStatus,
          remoteStatus,
          status,
        }),
      ),
      Layer.provide(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      yield* workflow.localStatus({ cwd: "/not-a-repo" });
      yield* workflow.remoteStatus({ cwd: "/not-a-repo" });
      yield* workflow.status({ cwd: "/not-a-repo" });

      assert.equal(localStatus.mock.calls.length, 0);
      assert.equal(remoteStatus.mock.calls.length, 0);
      assert.equal(status.mock.calls.length, 0);
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("returns an empty ref list when no VCS repository is detected", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const refs = yield* workflow.listRefs({ cwd: "/not-a-repo" });

      assert.deepStrictEqual(refs, {
        refs: [],
        isRepo: false,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("rejects a stacked action outside a Git repository", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow
        .runStackedAction({ actionId: "action-1", cwd: "/not-a-repo", action: "commit" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitManagerError",
        operation: "GitWorkflowService.runStackedAction",
        cwd: "/not-a-repo",
        detail: "/not-a-repo is not a Git repository.",
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("rejects a Git command outside a Git repository", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow.pullCurrentBranch("/not-a-repo").pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitCommandError",
        operation: "GitWorkflowService.pullCurrentBranch",
        command: "vcs-route",
        cwd: "/not-a-repo",
        reason: "not_a_repository",
        detail: "This directory is not a Git repository.",
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("structures workflow detection failures without exposing upstream details", () => {
    const cause = new VcsRepositoryDetectionError({
      operation: "VcsDriverRegistry.detect",
      cwd: "/repo",
      detail: "upstream detail must stay in the cause chain",
    });

    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow.status({ cwd: "/repo" }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitManagerError",
        operation: "GitWorkflowService.status",
        cwd: "/repo",
        detail: "Failed to detect a VCS repository for this Git workflow.",
      });
      expect(error.message).not.toContain(cause.detail);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.fail(cause),
        }),
      ),
    );
  });

  it.effect("structures command detection failures without exposing upstream details", () => {
    const cause = new VcsRepositoryDetectionError({
      operation: "VcsDriverRegistry.detect",
      cwd: "/repo",
      detail: "upstream command detail must stay in the cause chain",
    });

    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow.listRefs({ cwd: "/repo" }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitCommandError",
        operation: "GitWorkflowService.listRefs",
        command: "vcs-route",
        cwd: "/repo",
        detail: "Failed to detect a VCS repository for this Git command.",
      });
      expect(error.message).not.toContain(cause.detail);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.fail(cause),
        }),
      ),
    );
  });
});

const layerGitWorkflow = (platformLayer: Layer.Layer<never> = Layer.empty) =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-workflow-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(platformLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow())),
  );

  // Status polls on a WSL drive mount relax the stat check while the index refresh runs.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shows a WSL drive checkout's hidden edit once a slow refresh finishes, and never pulls over it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-remote-" });
        const mountPoint = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-drive-" }),
        );
        // The first refresh is held until released; any later one counts as slow and never ends.
        const refreshHeld = yield* Deferred.make<void>();
        const releaseRefresh = yield* Deferred.make<void>();
        const laterRefreshStarted = yield* Deferred.make<void>();
        const testDone = yield* Deferred.make<void>();
        let refreshes = 0;
        let released = false;
        const holdRefreshes = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
            ChildProcessSpawner.make((command) =>
              Effect.map(delegate.spawn(command), (handle) => {
                if (!ChildProcess.isStandardCommand(command) || !command.args.includes("--refresh"))
                  return handle;
                const hold =
                  ++refreshes === 1
                    ? Deferred.succeed(refreshHeld, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseRefresh)),
                      )
                    : released
                      ? Deferred.succeed(laterRefreshStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(testDone)),
                        )
                      : Effect.void;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: hold.pipe(Effect.andThen(handle.exitCode)),
                });
              }),
            ),
          ),
        );
        const onWslDrive = Layer.mergeAll(
          holdRefreshes,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (delegate) => ({
              ...delegate,
              readFileString: (path: string, encoding?: string) =>
                path === "/proc/self/mountinfo"
                  ? Effect.succeed(
                      [
                        "1 0 8:32 / / rw,relatime - ext4 /dev/sdc rw",
                        `2 1 0:52 / ${mountPoint} rw - 9p C:\\134 rw,aname=drvfs;path=C:\\`,
                      ].join("\n"),
                    )
                  : delegate.readFileString(path, encoding),
            })),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const path = yield* Path.Path;
          const git = (cwd: string, args: ReadonlyArray<string>) =>
            driver
              .execute({
                operation: "test.setupRepo",
                cwd,
                args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
              })
              .pipe(Effect.map((result) => result.stdout.trim()));
          const cwd = path.join(mountPoint, "repo");
          const assetPath = path.join(cwd, "asset.txt");
          yield* git(remote, ["init", "--bare", "-b", "main"]);
          yield* git(mountPoint, ["init", "-b", "main", "repo"]);
          // The host's own Git config may already relax the stat check; pin Git's default.
          yield* git(cwd, ["config", "core.checkStat", "default"]);
          yield* git(cwd, ["config", "core.trustctime", "true"]);
          yield* fileSystem.writeFileString(assetPath, "original\n");
          // An mtime older than the index keeps Git's racy-entry check from reading the file anyway.
          yield* fileSystem.utimes(assetPath, 1, 1);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "asset"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "upstream"]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["reset", "--keep", "HEAD~1"]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          // Same size and mtime, new inode and contents.
          yield* fileSystem.writeFileString(`${assetPath}.copy`, "modified\n");
          yield* fileSystem.utimes(`${assetPath}.copy`, 1, 1);
          yield* fileSystem.rename(`${assetPath}.copy`, assetPath);

          const poll = yield* driver
            .statusDetailsLocal(cwd, { includeNumstat: false })
            .pipe(Effect.forkChild);
          yield* Deferred.await(refreshHeld);
          yield* TestClock.adjust("3 seconds");
          assert.isFalse((yield* Fiber.join(poll)).hasWorkingTreeChanges);

          assert.equal(yield* workflow.autoPullDefaultBranch(cwd, "main"), "working-tree-changes");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);

          // The refresh leaves the dirty entry stale, so the index stays byte for byte the same.
          released = true;
          yield* Deferred.succeed(releaseRefresh, undefined);
          for (const _ of [1, 2]) {
            const status = yield* Effect.raceFirst(
              driver.statusDetailsLocal(cwd),
              Deferred.await(laterRefreshStarted).pipe(
                Effect.andThen(Effect.die("a poll waited on another timed index refresh")),
              ),
            );
            assert.deepStrictEqual(status.workingTree.files, [
              { path: "asset.txt", insertions: 1, deletions: 1 },
            ]);
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseRefresh, undefined).pipe(
              Effect.andThen(Deferred.succeed(testDone, undefined)),
            ),
          ),
          Effect.provide(layerGitWorkflow(onWslDrive)),
        );
      }).pipe(Effect.scoped),
  );
});
