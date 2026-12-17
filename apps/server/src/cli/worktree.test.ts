import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runWorktreeNew, runWorktreeRm } from "./worktree.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  ManagedPolicy.layerTest(),
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const runGit = Effect.fn("worktreeTest.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner.run({
    command: "git",
    args,
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  assert.equal(result.code, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
});

const writeBaseSettings = Effect.fn("worktreeTest.writeBaseSettings")(function* (enabled: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-home-" }),
  );
  const userdata = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(userdata, { recursive: true });
  yield* fs.writeFileString(
    path.join(userdata, "settings.json"),
    JSON.stringify({ worktreeWorkflowEnabled: enabled }),
  );
  return baseDir;
});

const initRepo = Effect.fn("worktreeTest.initRepo")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* runGit(dir, ["init", "-b", "main"]);
  yield* fs.writeFileString(path.join(dir, "README.md"), "hello\n");
  yield* runGit(dir, ["add", "README.md"]);
  yield* runGit(dir, ["commit", "-m", "initial"]);
});

it.layer(layerTest)("t3 worktree CLI", (it) => {
  it.effect("refuses when worktreeWorkflowEnabled is off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(false);
      const container = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-off-" }),
      );
      const mainDir = path.join(container, "main");
      yield* initRepo(mainDir);
      yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');

      const newErr = yield* runWorktreeNew({
        branch: "feat/demo",
        baseDir,
        cwd: mainDir,
      }).pipe(Effect.flip);
      assert.equal(newErr._tag, "WorktreeWorkflowOffError");
      assert.include(newErr.message, "Settings > Labs > Worktree workflow tools");

      const rmErr = yield* runWorktreeRm({
        target: "feat/demo",
        baseDir,
        cwd: mainDir,
      }).pipe(Effect.flip);
      assert.equal(rmErr._tag, "WorktreeWorkflowOffError");
      assert.include(rmErr.message, "Settings > Labs > Worktree workflow tools");
    }),
  );

  it.effect("exits with code 3 when repo is not in container layout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-plain-" }),
      );
      const repoDir = path.join(parent, "repo");
      yield* initRepo(repoDir);

      const err = yield* runWorktreeNew({
        branch: "feat/demo",
        baseDir,
        cwd: repoDir,
      }).pipe(Effect.flip);
      assert.equal(err._tag, "WorktreeLayoutRequiredError");
      assert.equal(err[Runtime.errorExitCode], 3);
      assert.include(err.message, "Settings > Labs > Worktree workflow");
    }),
  );

  it.effect("creates, links, migrates legacy .wt, and removes worktrees safely", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const container = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-container-" }),
      );
      const mainDir = path.join(container, "main");
      yield* initRepo(mainDir);
      yield* fs.writeFileString(path.join(container, ".wt"), "[wt]\n\tproject = octo/5\n");

      // Works when run from the container directory as well as main/.
      const worktreeDir = yield* runWorktreeNew({
        branch: "wt/feat/search",
        baseDir,
        cwd: container,
      });
      assert.equal(worktreeDir, path.join(container, "worktrees", "wt-feat-search"));
      assert.isTrue(yield* fs.exists(worktreeDir));
      assert.equal(yield* runGit(worktreeDir, ["branch", "--show-current"]), "wt/feat/search");
      assert.equal(yield* runGit(mainDir, ["config", "--get", "branch.feat/search.remote"]), ".");
      assert.equal(
        yield* runGit(mainDir, ["config", "--get", "branch.feat/search.merge"]),
        "refs/heads/wt/feat/search",
      );
      // One-time .wt migration wrote t3.json and kept .wt untouched.
      const t3Json = JSON.parse(yield* fs.readFileString(path.join(container, "t3.json"))) as {
        containerLayout?: boolean;
        projectBoard?: string;
      };
      assert.isTrue(t3Json.containerLayout);
      assert.equal(t3Json.projectBoard, "octo/5");
      assert.isTrue(yield* fs.exists(path.join(container, ".wt")));

      // Dirty worktree is refused without --force.
      yield* fs.writeFileString(path.join(worktreeDir, "untracked.txt"), "dirty\n");
      const dirtyErr = yield* runWorktreeRm({
        target: "feat/search",
        baseDir,
        cwd: mainDir,
      }).pipe(Effect.flip);
      assert.equal(dirtyErr._tag, "WorktreeCliError");
      assert.include(dirtyErr.message, "Uncommitted changes");

      // Commit makes wt/feat/search ahead of feat/search and main, refused without --force/--merged.
      yield* runGit(worktreeDir, ["add", "untracked.txt"]);
      yield* runGit(worktreeDir, ["commit", "-m", "work"]);
      const unmergedErr = yield* runWorktreeRm({
        target: worktreeDir,
        baseDir,
        cwd: mainDir,
      }).pipe(Effect.flip);
      assert.equal(unmergedErr._tag, "WorktreeCliError");
      assert.include(unmergedErr.message, "has commits not on");

      // --merged removes the worktree and wt/feat/search, and deletes ancestor tracking branch feat/search.
      const removed = yield* runWorktreeRm({
        target: worktreeDir,
        merged: true,
        baseDir,
        cwd: mainDir,
      });
      assert.equal(removed.worktreeBranch, "wt/feat/search");
      assert.isFalse(yield* fs.exists(worktreeDir));
      const runner = yield* ProcessRunner.ProcessRunner;
      const wtbExists = yield* runner.run({
        command: "git",
        args: ["show-ref", "--verify", "--quiet", "refs/heads/wt/feat/search"],
        cwd: mainDir,
      });
      assert.notEqual(wtbExists.code, 0);
      const localExists = yield* runner.run({
        command: "git",
        args: ["show-ref", "--verify", "--quiet", "refs/heads/feat/search"],
        cwd: mainDir,
      });
      assert.notEqual(localExists.code, 0);
    }),
  );

  it.effect("respects custom worktreeBranchPrefix and recognizes legacy wt/ on rm", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const container = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-prefix-" }),
      );
      const mainDir = path.join(container, "main");
      yield* initRepo(mainDir);
      yield* fs.writeFileString(
        path.join(container, "t3.json"),
        JSON.stringify({ containerLayout: true, worktreeBranchPrefix: "t3" }),
      );

      // Reuses custom prefix.
      const wtDir = yield* runWorktreeNew({
        branch: "fix/bug",
        baseDir,
        cwd: mainDir,
      });
      assert.equal(wtDir, path.join(container, "worktrees", "t3-fix-bug"));
      assert.equal(yield* runGit(wtDir, ["branch", "--show-current"]), "t3/fix/bug");
      yield* runWorktreeRm({ target: "fix/bug", baseDir, cwd: mainDir });
      assert.isFalse(yield* fs.exists(wtDir));

      // Also recognizes a legacy wt/ worktree on rm.
      const legacyDir = path.join(container, "worktrees", "wt-old-branch");
      yield* runGit(mainDir, ["worktree", "add", "--no-track", "-b", "wt/old-branch", legacyDir]);
      const removed = yield* runWorktreeRm({ target: "old-branch", baseDir, cwd: mainDir });
      assert.equal(removed.worktreeBranch, "wt/old-branch");
      assert.isFalse(yield* fs.exists(legacyDir));
    }),
  );

  it.effect("re-links a pushed branch to the worktree branch when reopened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-reopen-" }),
      );
      const originDir = path.join(root, "origin.git");
      const container = path.join(root, "repo");
      const mainDir = path.join(container, "main");
      yield* fs.makeDirectory(originDir, { recursive: true });
      yield* runGit(originDir, ["init", "--bare", "-b", "main"]);
      yield* initRepo(mainDir);
      yield* runGit(mainDir, ["remote", "add", "origin", originDir]);
      yield* runGit(mainDir, ["push", "-u", "origin", "main"]);
      yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');

      const wtDir = yield* runWorktreeNew({ branch: "feat/reopen", baseDir, cwd: mainDir });
      yield* fs.writeFileString(path.join(wtDir, "feature.txt"), "v1\n");
      yield* runGit(wtDir, ["add", "feature.txt"]);
      yield* runGit(wtDir, ["commit", "-m", "v1"]);
      yield* runGit(wtDir, ["push", "origin", "HEAD:feat/reopen"]);
      yield* runGit(mainDir, ["branch", "-f", "feat/reopen", "wt/feat/reopen"]);

      // Removing restores feat/reopen's upstream to origin/feat/reopen because it is ahead of main.
      yield* runWorktreeRm({ target: "feat/reopen", baseDir, cwd: mainDir });
      assert.equal(
        yield* runGit(mainDir, ["config", "--get", "branch.feat/reopen.remote"]),
        "origin",
      );
      assert.equal(
        yield* runGit(mainDir, ["config", "--get", "branch.feat/reopen.merge"]),
        "refs/heads/feat/reopen",
      );

      // Reopening re-links feat/reopen back to the local worktree branch so git pull works in main/.
      const reopenedDir = yield* runWorktreeNew({ branch: "feat/reopen", baseDir, cwd: mainDir });
      assert.equal(reopenedDir, wtDir);
      assert.equal(yield* runGit(mainDir, ["config", "--get", "branch.feat/reopen.remote"]), ".");
      assert.equal(
        yield* runGit(mainDir, ["config", "--get", "branch.feat/reopen.merge"]),
        "refs/heads/wt/feat/reopen",
      );
    }),
  );

  it.effect(
    "removes a branch whose name matches a subdirectory and handles '.' from a worktree subdirectory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* writeBaseSettings(true);
        const container = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-subdir-" }),
        );
        const mainDir = path.join(container, "main");
        yield* initRepo(mainDir);
        yield* fs.makeDirectory(path.join(mainDir, "docs"), { recursive: true });
        yield* fs.writeFileString(path.join(mainDir, "docs", "guide.md"), "hi\n");
        yield* runGit(mainDir, ["add", "docs/guide.md"]);
        yield* runGit(mainDir, ["commit", "-m", "add docs"]);
        yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');

        const docsWt = yield* runWorktreeNew({ branch: "docs", baseDir, cwd: mainDir });
        assert.isTrue(yield* fs.exists(docsWt));
        const removedDocs = yield* runWorktreeRm({ target: "docs", baseDir, cwd: mainDir });
        assert.equal(removedDocs.worktreeBranch, "wt/docs");
        assert.isFalse(yield* fs.exists(docsWt));

        const subWt = yield* runWorktreeNew({ branch: "feat/sub", baseDir, cwd: mainDir });
        const removedDot = yield* runWorktreeRm({
          target: ".",
          baseDir,
          cwd: path.join(subWt, "docs"),
        });
        assert.equal(removedDot.worktreeBranch, "wt/feat/sub");
        assert.isFalse(yield* fs.exists(subWt));
      }),
  );

  it.effect(
    "rejects branch names colliding with the branch prefix or an existing ref namespace without leaving orphans",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* writeBaseSettings(true);
        const container = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-collision-" }),
        );
        const mainDir = path.join(container, "main");
        yield* initRepo(mainDir);
        yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');

        const prefixErr = yield* runWorktreeNew({
          branch: "wt",
          baseDir,
          cwd: mainDir,
        }).pipe(Effect.flip);
        assert.equal(prefixErr._tag, "WorktreeCliError");
        assert.isFalse(yield* fs.exists(path.join(container, "worktrees", "wt-wt")));

        yield* runGit(mainDir, ["branch", "feat/sub"]);
        const nsErr = yield* runWorktreeNew({
          branch: "feat",
          baseDir,
          cwd: mainDir,
        }).pipe(Effect.flip);
        assert.equal(nsErr._tag, "WorktreeCliError");
        assert.isFalse(yield* fs.exists(path.join(container, "worktrees", "wt-feat")));
      }),
  );
});
