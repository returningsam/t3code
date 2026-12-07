import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { checkAntigravityCliStatus, checkAntigravityCliUsageLimits } from "./status.ts";

const encoder = new TextEncoder();

const settings = {
  enabled: true,
  binaryPath: "/fake/bin/agy",
  autoModeEscalations: "deny" as const,
  customModels: [],
};

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(
      yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)),
    );
  });

const handle = (output: { stdout?: string; stderr?: string; exitCode?: number }) => {
  const bytes = (value: string | undefined) =>
    value === undefined ? Stream.empty : Stream.succeed(encoder.encode(value));
  const code = ChildProcessSpawner.ExitCode(output.exitCode ?? 0);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(999_999_998),
    exitCode: Effect.succeed(code),
    exitStatus: Effect.succeed({ _tag: "Exited", code }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: bytes(output.stdout),
    stderr: bytes(output.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

/** Answers `agy --version` and `agy models` with recorded output. */
const agySpawner = (
  models: { stdout?: string; stderr?: string; exitCode?: number },
  version = "1.5.25",
) =>
  ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args : [];
    return Effect.succeed(
      args.includes("--version") ? handle({ stdout: `${version}\n` }) : handle(models),
    );
  });

const check = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  checkAntigravityCliStatus(settings, {}).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

describe("checkAntigravityCliStatus", () => {
  it.effect("reports a signed-in agy with its models", () =>
    Effect.gen(function* () {
      const snapshot = yield* check(agySpawner({ stdout: yield* readFixture("models.txt") }));
      assert.deepInclude(snapshot, {
        status: "ready",
        installed: true,
        version: "1.5.25",
        supportsTextGeneration: false,
      });
      assert.equal(snapshot.auth.status, "authenticated");
      assert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-high", "opus-5.5"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([0, 1])("tells the user to sign in with agy itself (exit code %s)", (exitCode) =>
    Effect.gen(function* () {
      const snapshot = yield* check(
        agySpawner({
          stderr:
            "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n",
          exitCode,
        }),
      );
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "Run `agy` in a terminal");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves sign-in unknown when agy lists no models", () =>
    Effect.gen(function* () {
      const snapshot = yield* check(agySpawner({ stdout: "" }));
      assert.equal(snapshot.auth.status, "unknown");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports agy as not installed when it cannot be spawned", () =>
    Effect.gen(function* () {
      const snapshot = yield* check(
        ChildProcessSpawner.make(() =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "spawn agy ENOENT",
            }),
          ),
        ),
      );
      assert.equal(snapshot.installed, false);
      assert.include(snapshot.message ?? "", "not installed");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an error for agy versions older than 1.5.1 without probing models", () =>
    Effect.gen(function* () {
      let modelsProbed = false;
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
        if (args.includes("--version")) return Effect.succeed(handle({ stdout: "1.5.0\n" }));
        modelsProbed = true;
        return Effect.succeed(handle({ stdout: "" }));
      });
      const snapshot = yield* check(spawner);
      assert.equal(snapshot.installed, true);
      assert.equal(snapshot.version, "1.5.0");
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.auth.status, "unknown");
      assert.include(snapshot.message ?? "", "1.5.1");
      assert.equal(modelsProbed, false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("discovers /help slash commands and quota usage limits when signed in", () =>
    Effect.gen(function* () {
      const modelsTxt = yield* readFixture("models.txt");
      const helpJson = yield* readFixture("help.json");
      const usageJson = yield* readFixture("usage.json");
      let discoveredNames: ReadonlyArray<string> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
        if (args.includes("--version")) return Effect.succeed(handle({ stdout: "1.5.25\n" }));
        if (args.includes("models")) return Effect.succeed(handle({ stdout: modelsTxt }));
        if (args.includes("/help")) return Effect.succeed(handle({ stdout: helpJson }));
        if (args.includes("usage")) return Effect.succeed(handle({ stdout: usageJson }));
        return Effect.succeed(handle({ exitCode: 1 }));
      });
      const snapshot = yield* checkAntigravityCliStatus(
        settings,
        {},
        {
          onHelpCommands: (commands) =>
            Effect.sync(() => {
              discoveredNames = commands.map((command) => command.name);
            }),
        },
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      assert.equal(snapshot.status, "ready");
      assert.include(discoveredNames, "usage");
      const slashNames = snapshot.slashCommands.map((command) => command.name);
      assert.include(slashNames, "compact");
      assert.include(slashNames, "usage");
      assert.include(slashNames, "credits");
      assert.notInclude(slashNames, "model");
      assert.equal(snapshot.usageLimits?.windows.length, 3);
      assert.equal(snapshot.usageLimits?.windows[1]?.label, "Gemini Pro");
      assert.deepEqual(snapshot.usageLimits?.windows[0]?.modelIds, ["opus-5.5"]);
      assert.deepEqual(snapshot.usageLimits?.windows[1]?.modelIds, []);
      assert.deepEqual(snapshot.usageLimits?.windows[2]?.modelIds, ["opus-5.5"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "omits usageLimits on older agy without usage subcommand and reports probeFailed on errors",
    () =>
      Effect.gen(function* () {
        for (const stderr of [
          'Error: unexpected argument "usage".\n',
          "Error: flags provided but not defined: -json\n",
          'Error: unknown command "usage"\n',
        ]) {
          const unsupportedSpawner = ChildProcessSpawner.make(() =>
            Effect.succeed(handle({ stderr, exitCode: 2 })),
          );
          const unsupported = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, unsupportedSpawner),
          );
          assert.isUndefined(unsupported);
        }

        const errorSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(handle({ stderr: "network timeout\n", exitCode: 1 })),
        );
        const failed = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, errorSpawner),
        );
        assert.equal(failed?.unavailable?.reason, "probeFailed");

        const jsonErrorSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            handle({
              stdout: JSON.stringify({ status: "ERROR", error: "quota backend unavailable" }),
              exitCode: 1,
            }),
          ),
        );
        const jsonFailed = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, jsonErrorSpawner),
        );
        assert.equal(jsonFailed?.unavailable?.reason, "probeFailed");
        assert.equal(jsonFailed?.unavailable?.message, "quota backend unavailable");

        const signedOutSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(handle({ stderr: "Error: Please sign in first.\n", exitCode: 1 })),
        );
        const signedOut = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, signedOutSpawner),
        );
        assert.equal(signedOut?.unavailable?.reason, "probeFailed");
        assert.include(signedOut?.unavailable?.message ?? "", "Run `agy` in a terminal");

        const malformedOkSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(handle({ stdout: "not json\n", exitCode: 0 })),
        );
        const malformedOk = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, malformedOkSpawner),
        );
        assert.equal(malformedOk?.unavailable?.reason, "probeFailed");

        const emptyGroupsSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            handle({
              stdout: JSON.stringify({
                status: "SUCCESS",
                command: { name: "usage", data: { groups: [] } },
              }),
              exitCode: 0,
            }),
          ),
        );
        const emptyGroups = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, emptyGroupsSpawner),
        );
        assert.equal(emptyGroups?.unavailable?.reason, "probeFailed");

        const signedOutOkSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            handle({
              stdout: JSON.stringify({ status: "ERROR", error: "Please sign in to check quota." }),
              exitCode: 0,
            }),
          ),
        );
        const signedOutOk = yield* checkAntigravityCliUsageLimits(settings, {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, signedOutOkSpawner),
        );
        assert.equal(signedOutOk?.unavailable?.reason, "probeFailed");
        assert.include(signedOutOk?.unavailable?.message ?? "", "Run `agy` in a terminal");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
