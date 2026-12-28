import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ANTIGRAVITY_CLI_PROVIDER } from "./cliCommands.ts";
import {
  makeAntigravityCliDriver,
  type AntigravityCliDriverAdapterFactoryInput,
} from "./driver.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const encoder = new TextEncoder();

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(
      yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)),
    );
  });

const makeHandle = (output: { stdout?: string; stderr?: string; exitCode?: number }) => {
  const code = ChildProcessSpawner.ExitCode(output.exitCode ?? 0);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(999_999_990),
    exitCode: Effect.succeed(code),
    exitStatus: Effect.succeed({ _tag: "Exited", code }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout:
      output.stdout === undefined ? Stream.empty : Stream.succeed(encoder.encode(output.stdout)),
    stderr:
      output.stderr === undefined ? Stream.empty : Stream.succeed(encoder.encode(output.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

const makeStubAdapter = (instanceId: ProviderInstanceId) =>
  ProviderAdapter.ProviderAdapter.of({
    instanceId,
    driver: ANTIGRAVITY_CLI_PROVIDER,
    getCapabilities: () => Effect.die("unused"),
    planSelectionTransition: () => Effect.die("unused"),
    openSession: () => Effect.die("unused"),
  });

describe("makeAntigravityCliDriver", () => {
  it.effect("discovers slash commands, usage limits, and CLI skills with filesystem fallback", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const modelsTxt = yield* readFixture("models.txt");
      const helpJson = yield* readFixture("help.json");
      const skillsJson = yield* readFixture("skills.json");
      const usageJson = yield* readFixture("usage.json");
      let failSkillsCli = false;

      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
        if (args.includes("--version")) return Effect.succeed(makeHandle({ stdout: "1.5.25\n" }));
        if (args.includes("models")) return Effect.succeed(makeHandle({ stdout: modelsTxt }));
        if (args.includes("/help")) return Effect.succeed(makeHandle({ stdout: helpJson }));
        if (args.includes("usage")) return Effect.succeed(makeHandle({ stdout: usageJson }));
        if (args.includes("/skills")) {
          return Effect.succeed(
            failSkillsCli ? makeHandle({ exitCode: 1 }) : makeHandle({ stdout: skillsJson }),
          );
        }
        return Effect.succeed(makeHandle({ exitCode: 1 }));
      });

      const home = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(cwd, ".agents", "skills", "fallback-skill"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(cwd, ".agents", "skills", "fallback-skill", "SKILL.md"),
        "---\nname: fallback-skill\ndescription: From filesystem\n---\n",
      );

      const driver = makeAntigravityCliDriver({
        makeOrchestrationAdapter: ({ instanceId }) => Effect.succeed(makeStubAdapter(instanceId)),
      });

      const instance = yield* driver
        .create({
          instanceId: ProviderInstanceId.make("antigravityCli"),
          displayName: "Antigravity CLI",
          accentColor: undefined,
          environment: [{ name: "HOME", value: home, sensitive: false }],
          enabled: true,
          config: {
            enabled: true,
            binaryPath: "/fake/bin/agy",
            autoModeEscalations: "deny",
            customModels: [],
          },
        })
        .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const pendingSnapshot = yield* (
        instance.snapshotForCwd?.("/workspace/project") ?? instance.snapshot.getSnapshot
      );
      assert.equal(pendingSnapshot.status, "warning");
      assert.equal(
        "slashCommandsPending" in pendingSnapshot
          ? pendingSnapshot.slashCommandsPending
          : undefined,
        true,
      );

      assert.isDefined(instance.workspaceRescans);
      const rescanFiber = yield* Stream.runHead(instance.workspaceRescans!).pipe(Effect.forkChild);

      const refreshed = yield* instance.snapshot.refresh;
      assert.equal(refreshed.status, "ready");
      assert.include(
        refreshed.slashCommands.map((command) => command.name),
        "usage",
      );
      assert.equal(refreshed.usageLimits?.windows.length, 3);
      const rescannedCwd = yield* Fiber.join(rescanFiber);
      assert.equal(
        rescannedCwd._tag === "Some" ? rescannedCwd.value : undefined,
        "/workspace/project",
      );

      const cliSnapshot = yield* (
        instance.snapshotForCwd?.("/workspace/project") ?? instance.snapshot.getSnapshot
      );
      assert.equal(
        "slashCommandsPending" in cliSnapshot ? cliSnapshot.slashCommandsPending : undefined,
        false,
      );
      assert.deepEqual(
        cliSnapshot.skills.map((skill) => [skill.name, skill.scope]),
        [
          ["antigravity-guide", "system"],
          ["herd-review", "user"],
          ["release", "project"],
          ["wt:pr", "user"],
        ],
      );

      assert.isDefined(instance.invalidateCaches);
      yield* instance.invalidateCaches ?? Effect.void;

      failSkillsCli = true;
      const fallbackSnapshot = yield* (
        instance.snapshotForCwd?.(cwd) ?? instance.snapshot.getSnapshot
      );
      assert.deepEqual(
        fallbackSnapshot.skills.map((skill) => [skill.name, skill.scope]),
        [["fallback-skill", "project"]],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "merges cached built-in skills with fresh filesystem skills in discoverTurnSkills and clears on invalidateCaches",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const modelsTxt = yield* readFixture("models.txt");
        const helpJson = yield* readFixture("help.json");
        const skillsJson = yield* readFixture("skills.json");
        const usageJson = yield* readFixture("usage.json");

        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          if (args.includes("--version")) return Effect.succeed(makeHandle({ stdout: "1.5.25\n" }));
          if (args.includes("models")) return Effect.succeed(makeHandle({ stdout: modelsTxt }));
          if (args.includes("/help")) return Effect.succeed(makeHandle({ stdout: helpJson }));
          if (args.includes("usage")) return Effect.succeed(makeHandle({ stdout: usageJson }));
          if (args.includes("/skills")) return Effect.succeed(makeHandle({ stdout: skillsJson }));
          return Effect.succeed(makeHandle({ exitCode: 1 }));
        });

        let capturedFactoryInput: AntigravityCliDriverAdapterFactoryInput | undefined;
        const driver = makeAntigravityCliDriver({
          makeOrchestrationAdapter: (input) => {
            capturedFactoryInput = input;
            return Effect.succeed(makeStubAdapter(input.instanceId));
          },
        });

        const home = yield* fileSystem.makeTempDirectoryScoped();
        const cwd = yield* fileSystem.makeTempDirectoryScoped();
        const instanceId = ProviderInstanceId.make("antigravityCli");
        const instance = yield* driver
          .create({
            instanceId,
            displayName: "Antigravity CLI",
            accentColor: undefined,
            environment: [{ name: "HOME", value: home, sensitive: false }],
            enabled: true,
            config: {
              enabled: true,
              binaryPath: "/fake/bin/agy",
              autoModeEscalations: "deny",
              customModels: [],
            },
          })
          .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* instance.snapshot.refresh;
        yield* instance.snapshotForCwd?.(cwd) ?? instance.snapshot.getSnapshot;

        yield* fileSystem.makeDirectory(path.join(cwd, ".agents", "skills", "mid-session"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(cwd, ".agents", "skills", "mid-session", "SKILL.md"),
          "---\nname: mid-session\ndescription: Added mid-session\n---\n",
        );

        assert.isDefined(capturedFactoryInput);
        const beforeInvalidate = yield* capturedFactoryInput!.discoverTurnSkills(cwd);
        assert.deepEqual(
          beforeInvalidate.map((skill) => skill.name),
          ["antigravity-guide", "mid-session"],
        );

        yield* instance.invalidateCaches ?? Effect.void;
        const afterInvalidate = yield* capturedFactoryInput!.discoverTurnSkills(cwd);
        assert.deepEqual(
          afterInvalidate.map((skill) => skill.name),
          ["mid-session"],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
