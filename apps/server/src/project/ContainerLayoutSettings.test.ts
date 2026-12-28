import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContainerLayoutEnabled from "../vcs/ContainerLayoutEnabled.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ContainerLayoutSettings from "./ContainerLayoutSettings.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const runGit = Effect.fn("containerLayoutSettingsTest.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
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

const initRepo = Effect.fn("containerLayoutSettingsTest.initRepo")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* runGit(dir, ["init", "-b", "main"]);
  yield* fs.writeFileString(path.join(dir, "README.md"), "hello\n");
  yield* runGit(dir, ["add", "README.md"]);
  yield* runGit(dir, ["commit", "-m", "initial"]);
});

const makeLayer = (options?: {
  readonly enabled?: boolean;
  readonly activeThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
}) => {
  const base = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
  );
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-container-layout-settings-",
  }).pipe(Layer.provideMerge(base));
  const settingsLayer = ServerSettings.layerTest({
    worktreeWorkflowEnabled: options?.enabled ?? true,
  });
  const enabledLayer = ContainerLayoutEnabled.layer.pipe(Layer.provide(settingsLayer));
  const gitLayer = GitVcsDriver.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(enabledLayer),
    Layer.provide(configLayer),
  );
  const metadataLayer = Layer.merge(
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: () => Effect.succeed(null),
    }),
    Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
      invalidate: () => Effect.void,
      resolvePath: () => Effect.succeed(null),
    }),
  );
  const projectLayer = RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(metadataLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(enabledLayer),
    Layer.provideMerge(configLayer),
  );
  const projectionOverride =
    options?.activeThreads === undefined
      ? ProjectionStore.layer.pipe(Layer.provide(projectLayer))
      : Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: options.activeThreads!,
              archivedThreads: [],
            }),
        });
  return ContainerLayoutSettings.layer.pipe(
    Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(projectLayer))),
    Layer.provideMerge(projectLayer),
    Layer.provideMerge(projectionOverride),
    Layer.provideMerge(gitLayer),
    Layer.provideMerge(enabledLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(base),
  );
};

const makeShellThread = (
  projectId: ProjectId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(ThreadId.make("thread:active")),
  projectId,
  title: "Working thread",
  ...overrides,
});

it.effect(
  "converts a main checkout, repairs linked worktrees, writes t3.json, and updates project root",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-convert-ok-" }),
      );
      const repoDir = path.join(parent, "demo");
      yield* initRepo(repoDir);
      yield* fs.writeFileString(path.join(repoDir, ".gitignore"), ".nested-wt/\n");
      yield* runGit(repoDir, ["add", ".gitignore"]);
      yield* runGit(repoDir, ["commit", "-m", "ignore nested worktree"]);

      const externalWt = path.join(parent, "external-wt");
      const nestedWt = path.join(repoDir, ".nested-wt");
      yield* runGit(repoDir, ["worktree", "add", "-b", "ext", externalWt]);
      yield* runGit(repoDir, ["worktree", "add", "-b", "nested", nestedWt]);

      const projects = yield* ProjectService.ProjectService;
      const containerLayout = yield* ContainerLayoutSettings.ContainerLayoutSettings;
      const projectId = ProjectId.make("project:convert-ok");
      yield* projects.create({
        commandId: CommandId.make("cmd:create:convert-ok"),
        projectId,
        title: "Demo App",
        workspaceRoot: repoDir,
      });

      const before = yield* containerLayout.read(projectId);
      assert.equal(before.unavailable, "no-main-folder");
      assert.isTrue(before.convertible);

      const result = yield* containerLayout.convert(projectId);
      assert.equal(result.container, repoDir);
      assert.equal(result.mainCheckout, path.join(repoDir, "main"));
      assert.equal(result.previousWorkspaceRoot, repoDir);
      assert.equal(result.repairedWorktrees.length, 2);
      assert.isTrue(result.layout.containerLayout);
      assert.isNull(result.layout.unavailable);
      assert.isFalse(result.layout.convertible);

      assert.isTrue(yield* fs.exists(path.join(repoDir, "main", ".git")));
      assert.isTrue(yield* fs.exists(path.join(repoDir, "worktrees")));
      const t3Json = JSON.parse(yield* fs.readFileString(path.join(repoDir, "t3.json"))) as {
        containerLayout?: boolean;
      };
      assert.isTrue(t3Json.containerLayout);

      // Project root updated while keeping original title.
      const updatedProject = Option.getOrThrow(yield* projects.getById(projectId));
      assert.equal(updatedProject.workspaceRoot, repoDir);
      assert.equal(updatedProject.title, "Demo App");

      // Both linked worktrees still work after repair.
      assert.equal(yield* runGit(externalWt, ["branch", "--show-current"]), "ext");
      assert.equal(
        yield* runGit(path.join(repoDir, "main", ".nested-wt"), ["branch", "--show-current"]),
        "nested",
      );
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("refuses conversion when worktreeWorkflowEnabled is off", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-convert-off-" }),
    );
    const repoDir = path.join(parent, "demo");
    yield* initRepo(repoDir);

    const projects = yield* ProjectService.ProjectService;
    const containerLayout = yield* ContainerLayoutSettings.ContainerLayoutSettings;
    const projectId = ProjectId.make("project:convert-off");
    yield* projects.create({
      commandId: CommandId.make("cmd:create:convert-off"),
      projectId,
      title: "Demo",
      workspaceRoot: repoDir,
    });

    const read = yield* containerLayout.read(projectId);
    assert.equal(read.unavailable, "worktree-workflow-off");
    assert.isFalse(read.convertible);

    const err = yield* containerLayout.convert(projectId).pipe(Effect.flip);
    assert.equal(err._tag, "ContainerLayoutError");
    assert.equal(err.operation, "convert");
    assert.include(err.detail, "Worktree workflow tools are off");
  }).pipe(Effect.scoped, Effect.provide(makeLayer({ enabled: false }))),
);

it.effect(
  "refuses conversion when main checkout or a linked worktree has uncommitted changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-convert-dirty-" }),
      );
      const repoDir = path.join(parent, "demo");
      yield* initRepo(repoDir);
      const linkedWt = path.join(parent, "linked-wt");
      yield* runGit(repoDir, ["worktree", "add", "-b", "topic", linkedWt]);

      const projects = yield* ProjectService.ProjectService;
      const containerLayout = yield* ContainerLayoutSettings.ContainerLayoutSettings;
      const projectId = ProjectId.make("project:convert-dirty");
      yield* projects.create({
        commandId: CommandId.make("cmd:create:convert-dirty"),
        projectId,
        title: "Dirty Demo",
        workspaceRoot: repoDir,
      });

      // Dirty main checkout.
      const mainDirtyFile = path.join(repoDir, "untracked.txt");
      yield* fs.writeFileString(mainDirtyFile, "dirty\n");
      const mainErr = yield* containerLayout.convert(projectId).pipe(Effect.flip);
      assert.equal(mainErr._tag, "ContainerLayoutError");
      assert.include(mainErr.detail, "main checkout");
      yield* fs.remove(mainDirtyFile);

      // Dirty linked worktree.
      const wtDirtyFile = path.join(linkedWt, "notes.txt");
      yield* fs.writeFileString(wtDirtyFile, "dirty\n");
      const wtErr = yield* containerLayout.convert(projectId).pipe(Effect.flip);
      assert.equal(wtErr._tag, "ContainerLayoutError");
      assert.include(wtErr.detail, "linked worktree");
      assert.isTrue(yield* fs.exists(path.join(repoDir, ".git")));
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("refuses conversion when a thread on the project has an active run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-convert-active-" }),
    );
    const repoDir = path.join(parent, "demo");
    yield* initRepo(repoDir);

    const projectId = ProjectId.make("project:convert-active");
    const layer = makeLayer({
      activeThreads: [makeShellThread(projectId)],
    });

    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const containerLayout = yield* ContainerLayoutSettings.ContainerLayoutSettings;
      yield* projects.create({
        commandId: CommandId.make("cmd:create:convert-active"),
        projectId,
        title: "Active Demo",
        workspaceRoot: repoDir,
      });

      const err = yield* containerLayout.convert(projectId).pipe(Effect.flip);
      assert.equal(err._tag, "ContainerLayoutError");
      assert.include(err.detail, "Working thread");
      assert.isTrue(yield* fs.exists(path.join(repoDir, ".git")));
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(NodeServices.layer, ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  ),
);

it.effect("refuses conversion when another project or thread worktree lives inside the root", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-convert-nested-" }),
    );
    const repoDir = path.join(parent, "monorepo");
    yield* initRepo(repoDir);
    const packageDir = path.join(repoDir, "packages", "web");
    yield* fs.makeDirectory(packageDir, { recursive: true });
    const nestedWorktreeDir = path.join(repoDir, ".nested-worktree");

    const rootProjectId = ProjectId.make("project:convert-root");
    const subProjectId = ProjectId.make("project:convert-sub");

    // First verify another project registered inside root blocks conversion.
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const containerLayout = yield* ContainerLayoutSettings.ContainerLayoutSettings;
      yield* projects.create({
        commandId: CommandId.make("cmd:create:root"),
        projectId: rootProjectId,
        title: "Monorepo",
        workspaceRoot: repoDir,
      });
      yield* projects.create({
        commandId: CommandId.make("cmd:create:sub"),
        projectId: subProjectId,
        title: "Web Package",
        workspaceRoot: packageDir,
      });

      const err = yield* containerLayout.convert(rootProjectId).pipe(Effect.flip);
      assert.equal(err._tag, "ContainerLayoutError");
      assert.include(err.detail, "Web Package");
      assert.isTrue(yield* fs.exists(path.join(repoDir, ".git")));
    }).pipe(Effect.provide(makeLayer()));

    // Next verify a non-deleted thread on another project whose worktreePath sits inside root blocks conversion.
    const otherProjectId = ProjectId.make("project:other");
    const nestedThreadLayer = makeLayer({
      activeThreads: [
        makeShellThread(otherProjectId, {
          id: ThreadId.make("thread:nested-wt"),
          title: "Nested worktree thread",
          worktreePath: nestedWorktreeDir,
          activeRunId: null,
          status: "idle",
        }),
      ],
    });
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const containerLayout = yield* ContainerLayoutSettings.ContainerLayoutSettings;
      yield* projects.create({
        commandId: CommandId.make("cmd:create:root-2"),
        projectId: rootProjectId,
        title: "Monorepo",
        workspaceRoot: repoDir,
      });

      const err = yield* containerLayout.convert(rootProjectId).pipe(Effect.flip);
      assert.equal(err._tag, "ContainerLayoutError");
      assert.include(err.detail, "Nested worktree thread");
      assert.isTrue(yield* fs.exists(path.join(repoDir, ".git")));
    }).pipe(Effect.provide(nestedThreadLayer));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(NodeServices.layer, ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer))),
    ),
  ),
);
