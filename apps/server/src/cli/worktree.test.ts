import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Runtime from "effect/Runtime";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { REMOVAL_MARK } from "../vcs/worktreeRemoval.ts";
import { runWorktreeGc, runWorktreeNew, runWorktreeRm, runWorktreeTrack } from "./worktree.ts";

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
  it.effect("track relinks, fast-forwards, and reports divergence", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const container = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-track-" }),
      );
      const mainDir = path.join(container, "main");
      yield* initRepo(mainDir);
      yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');
      const wtDir = yield* runWorktreeNew({ branch: "feat/track", baseDir, cwd: mainDir });
      const commit = Effect.fnUntraced(function* (name: string) {
        yield* fs.writeFileString(path.join(wtDir, name), `${name}\n`);
        yield* runGit(wtDir, ["add", name]);
        yield* runGit(wtDir, ["commit", "-m", name]);
      });

      yield* commit("one.txt");
      yield* runGit(mainDir, ["config", "branch.feat/track.remote", "origin"]);
      yield* runGit(mainDir, ["config", "branch.feat/track.merge", "refs/heads/feat/track"]);
      const relinked = yield* runWorktreeTrack({ baseDir, cwd: wtDir });
      assert.deepEqual(relinked, {
        line: "feat/track: set upstream to wt/feat/track (was origin/feat/track), fast-forwarded 1 commit",
        failed: false,
      });
      assert.equal(
        yield* runGit(mainDir, ["rev-parse", "feat/track"]),
        yield* runGit(mainDir, ["rev-parse", "wt/feat/track"]),
      );

      const own = yield* runGit(mainDir, [
        "commit-tree",
        "-p",
        "feat/track",
        "-m",
        "own",
        "feat/track^{tree}",
      ]);
      yield* runGit(mainDir, ["branch", "-f", "feat/track", own]);
      yield* commit("two.txt");
      const diverged = yield* runWorktreeTrack({ branch: "feat/track", baseDir, cwd: mainDir });
      assert.isTrue(diverged.failed);
      assert.include(diverged.line, "diverged from wt/feat/track (1 commit of its own, 1 behind)");
      assert.equal(yield* runGit(mainDir, ["rev-parse", "feat/track"]), own);
    }),
  );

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
      assert.deepEqual(removed.trackingBranch, { branch: "feat/search", outcome: "removed" });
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

  it.effect(
    "deletes a squash-merged tracking branch that pulled from wt/<branch> under --merged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* writeBaseSettings(true);
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-squash-" }),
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

        const wtDir = yield* runWorktreeNew({ branch: "feat/squash", baseDir, cwd: mainDir });
        yield* fs.writeFileString(path.join(wtDir, "feature.txt"), "squash work\n");
        yield* runGit(wtDir, ["add", "feature.txt"]);
        yield* runGit(wtDir, ["commit", "-m", "feature commit"]);
        // Simulate pulling the worktree's commit into main/'s tracking branch, then switching back.
        yield* runGit(mainDir, ["checkout", "feat/squash"]);
        yield* runGit(mainDir, ["pull", "--ff-only"]);
        yield* runGit(mainDir, ["checkout", "main"]);

        // Simulate squash merge on origin/main (original commit is NOT an ancestor of origin/main).
        yield* fs.writeFileString(path.join(mainDir, "feature.txt"), "squash work\n");
        yield* runGit(mainDir, ["add", "feature.txt"]);
        yield* runGit(mainDir, ["commit", "-m", "feat: squash (#1)"]);
        yield* runGit(mainDir, ["push", "origin", "main"]);

        const removed = yield* runWorktreeRm({
          target: "feat/squash",
          merged: true,
          baseDir,
          cwd: mainDir,
        });
        assert.equal(removed.worktreeBranch, "wt/feat/squash");
        assert.deepEqual(removed.trackingBranch, { branch: "feat/squash", outcome: "removed" });
        const runner = yield* ProcessRunner.ProcessRunner;
        const trackingRef = yield* runner.run({
          command: "git",
          args: ["show-ref", "--verify", "--quiet", "refs/heads/feat/squash"],
          cwd: mainDir,
        });
        assert.notEqual(trackingRef.code, 0);
      }),
  );

  it.effect(
    "keeps tracking branch with reason when checked out in main/ or ahead with unpushed commits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* writeBaseSettings(true);
        const container = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-kept-" }),
        );
        const mainDir = path.join(container, "main");
        yield* initRepo(mainDir);
        yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');

        // Case 1: tracking branch is checked out in main/.
        const checkedOutWt = yield* runWorktreeNew({
          branch: "feat/checked-out",
          baseDir,
          cwd: mainDir,
        });
        yield* runGit(mainDir, ["checkout", "feat/checked-out"]);
        const keptCheckedOut = yield* runWorktreeRm({
          target: "feat/checked-out",
          merged: true,
          baseDir,
          cwd: mainDir,
        });
        assert.isFalse(yield* fs.exists(checkedOutWt));
        assert.deepEqual(keptCheckedOut.trackingBranch, {
          branch: "feat/checked-out",
          outcome: "kept",
          reason: `checked out in ${mainDir}`,
        });
        assert.equal(yield* runGit(mainDir, ["branch", "--show-current"]), "feat/checked-out");
        const runner = yield* ProcessRunner.ProcessRunner;
        const checkedOutRemote = yield* runner.run({
          command: "git",
          args: ["config", "--get", "branch.feat/checked-out.remote"],
          cwd: mainDir,
        });
        assert.notEqual(checkedOutRemote.code, 0);
        yield* runGit(mainDir, ["checkout", "main"]);

        // Case 2: tracking branch has an extra unpushed local commit beyond wt/<branch> and main.
        const unpushedWt = yield* runWorktreeNew({
          branch: "feat/extra-local",
          baseDir,
          cwd: mainDir,
        });
        yield* runGit(mainDir, ["checkout", "feat/extra-local"]);
        yield* fs.writeFileString(path.join(mainDir, "extra.txt"), "local-only\n");
        yield* runGit(mainDir, ["add", "extra.txt"]);
        yield* runGit(mainDir, ["commit", "-m", "extra local commit"]);
        yield* runGit(mainDir, ["checkout", "main"]);

        const keptUnpushed = yield* runWorktreeRm({
          target: "feat/extra-local",
          merged: true,
          baseDir,
          cwd: mainDir,
        });
        assert.isFalse(yield* fs.exists(unpushedWt));
        assert.deepEqual(keptUnpushed.trackingBranch, {
          branch: "feat/extra-local",
          outcome: "kept",
          reason: "has unpushed commits",
        });
        const unpushedExists = yield* runner.run({
          command: "git",
          args: ["show-ref", "--verify", "--quiet", "refs/heads/feat/extra-local"],
          cwd: mainDir,
        });
        assert.equal(unpushedExists.code, 0);
      }),
  );

  it.effect(
    "keeps tracking branch with pushed commits not on wt/<branch> under --merged and reports origin tracking without --merged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* writeBaseSettings(true);
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-wt-pushed-diverged-" }),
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

        // Case 1: --merged keeps a tracking branch with a pushed commit that wt/<branch> lacks.
        const divergedWt = yield* runWorktreeNew({
          branch: "feat/diverged",
          baseDir,
          cwd: mainDir,
        });
        yield* runGit(mainDir, ["checkout", "feat/diverged"]);
        yield* fs.writeFileString(path.join(mainDir, "diverged.txt"), "pushed elsewhere\n");
        yield* runGit(mainDir, ["add", "diverged.txt"]);
        yield* runGit(mainDir, ["commit", "-m", "diverged commit"]);
        yield* runGit(mainDir, ["push", "origin", "feat/diverged:refs/heads/backup-diverged"]);
        yield* runGit(mainDir, ["checkout", "main"]);

        const keptDiverged = yield* runWorktreeRm({
          target: "feat/diverged",
          merged: true,
          baseDir,
          cwd: mainDir,
        });
        assert.isFalse(yield* fs.exists(divergedWt));
        assert.deepEqual(keptDiverged.trackingBranch, {
          branch: "feat/diverged",
          outcome: "kept",
          reason: "has commits not on wt/feat/diverged",
        });

        // Case 2: without --merged, a tracking branch whose remote origin/<branch> exists restores origin upstream.
        const publishedWt = yield* runWorktreeNew({
          branch: "feat/published",
          baseDir,
          cwd: mainDir,
        });
        yield* runGit(publishedWt, ["push", "origin", "HEAD:feat/published"]);
        const keptOrigin = yield* runWorktreeRm({
          target: "feat/published",
          merged: false,
          baseDir,
          cwd: mainDir,
        });
        assert.isFalse(yield* fs.exists(publishedWt));
        assert.deepEqual(keptOrigin.trackingBranch, {
          branch: "feat/published",
          outcome: "kept",
          reason: "tracks origin/feat/published",
        });
        assert.equal(
          yield* runGit(mainDir, ["config", "--get", "branch.feat/published.remote"]),
          "origin",
        );
      }),
  );

  it.effect("gc keeps merged worktrees a T3 Code thread works in or T3 Code made", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const container = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-gc-" }),
      );
      const mainDir = path.join(container, "main");
      yield* initRepo(mainDir);
      yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');
      const wtDir = yield* runWorktreeNew({ branch: "done", baseDir, cwd: mainDir });
      yield* fs.writeFileString(path.join(wtDir, "done.txt"), "done\n");
      yield* runGit(wtDir, ["add", "done.txt"]);
      yield* runGit(wtDir, ["commit", "-m", "done"]);
      yield* runGit(mainDir, ["merge", "--ff-only", "wt/done"]);

      const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
      const timestamp = "2026-12-01T00:00:00.000Z";
      const recordThread = (deletedAt: string | null) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM orchestration_v2_projection_threads`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
            thread_id: "thread-1",
            project_id: "project-1",
            title: "done",
            default_provider: "codex",
            runtime_mode: "full-access",
            interaction_mode: "default",
            created_at: timestamp,
            updated_at: timestamp,
            deleted_at: deletedAt,
            payload_json: JSON.stringify({ worktreePath: wtDir }),
          })}`;
        }).pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
      const gc = runWorktreeGc({ dryRun: true, baseDir, cwd: mainDir }).pipe(
        Effect.map(({ output }) => output.join("\n")),
      );

      yield* recordThread(null);
      assert.include(
        yield* gc,
        "skipped wt-done (wt/done): merged into main, but a T3 Code thread works in it",
      );
      yield* recordThread(timestamp);
      assert.notInclude(yield* gc, "T3 Code");

      // A worktree T3 Code made for a thread is its own to remove, even once the thread is deleted.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO task_folders ${sql.insert({
          root: wtDir,
          real_root: wtDir,
          project_id: "project-1",
          project_root: mainDir,
          anchor: mainDir,
          project_path: wtDir,
          project_is_worktree: 1,
          created_at: timestamp,
        })}`;
      }).pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
      assert.include(
        yield* gc,
        "skipped wt-done (wt/done): merged into main, but T3 Code made it for a thread and still has it on record",
      );

      yield* fs.writeFileString(dbPath, "not a database");
      assert.include(
        yield* gc,
        `merged into main, but T3 Code's threads in ${dbPath} couldn't be read`,
      );
    }),
  );

  it.effect("refuses rm without --force and skips gc when a worktree has a removal mark", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* writeBaseSettings(true);
      const container = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-removing-" }),
      );
      const mainDir = path.join(container, "main");
      yield* initRepo(mainDir);
      yield* fs.writeFileString(path.join(container, "t3.json"), '{"containerLayout":true}\n');
      const marked = yield* runWorktreeNew({ branch: "marked", baseDir, cwd: mainDir });
      const clean = yield* runWorktreeNew({ branch: "clean", baseDir, cwd: mainDir });
      for (const [dir, name] of [
        [marked, "marked"],
        [clean, "clean"],
      ] as const) {
        yield* fs.writeFileString(path.join(dir, `${name}.txt`), `${name}\n`);
        yield* runGit(dir, ["add", `${name}.txt`]);
        yield* runGit(dir, ["commit", "-m", name]);
        yield* runGit(mainDir, ["merge", "--no-ff", "-m", `merge ${name}`, `wt/${name}`]);
      }

      const adminDir = yield* runGit(marked, ["rev-parse", "--absolute-git-dir"]);
      const aside = `${marked}.removing-abc123`;
      yield* fs.makeDirectory(aside);
      yield* fs.rename(path.join(marked, "README.md"), path.join(aside, "README.md"));
      yield* fs.writeFileString(path.join(adminDir, REMOVAL_MARK), aside);

      const error = yield* runWorktreeRm({ target: marked, baseDir, cwd: mainDir }).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "WorktreeCliError");
      assert.include(error.message, "running or was interrupted");
      assert.include(error.message, "--force");
      assert.isTrue(yield* fs.exists(path.join(aside, "README.md")));
      assert.isFalse(yield* fs.exists(path.join(marked, "README.md")));

      const runner = yield* ProcessRunner.ProcessRunner;
      const gc = yield* runWorktreeGc({
        baseDir,
        cwd: mainDir,
        nowMs: 4_102_444_800_000,
      }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              input.command === "lsof"
                ? Effect.succeed({
                    stdout: "p1\ncnode\nn/\n",
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : runner.run(input),
          }),
        ),
      );
      assert.isFalse(gc.failed);
      assert.include(
        gc.output.join("\n"),
        "skipped wt-marked (wt/marked): another removal is running or was interrupted",
      );
      assert.isTrue(yield* fs.exists(marked));
      assert.isFalse(yield* fs.exists(clean));

      yield* runWorktreeRm({ target: marked, force: true, baseDir, cwd: mainDir });
      assert.isFalse(yield* fs.exists(marked));
      assert.isFalse(yield* fs.exists(aside));
    }),
  );
});
