import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AntigravityCliDriver } from "./driver.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const decodeStdinLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
    }),
  ),
);

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(
      yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)),
    );
  });

const makeHandle = (output: { stdout?: string; stderr?: string; exitCode?: number }) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(999_999_990),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.exitCode ?? 0)),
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

describe("AntigravityCliDriver", () => {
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

      const instance = yield* AntigravityCliDriver.create({
        instanceId: ProviderInstanceId.make("antigravityCli"),
        displayName: "Antigravity CLI",
        accentColor: undefined,
        environment: [{ name: "HOME", value: home, sensitive: false }],
        enabled: true,
        config: { enabled: true, binaryPath: "/fake/bin/agy", customModels: [] },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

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
    "merges cached built-in skills with fresh filesystem skills on turn send and clears on invalidateCaches",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const modelsTxt = yield* readFixture("models.txt");
        const helpJson = yield* readFixture("help.json");
        const skillsJson = yield* readFixture("skills.json");
        const usageJson = yield* readFixture("usage.json");
        const twoTurns = yield* readFixture("two-turns.ndjson");
        const transcriptLines = twoTurns.split("\n").filter((line) => line.length > 0);
        const initLine = transcriptLines[0] ?? "";
        const turnLines = transcriptLines.slice(1);
        const turnResultIndex = turnLines.findIndex((line) => line.includes('"event":"result"'));
        const singleTurnLines = turnLines.slice(0, turnResultIndex + 1);
        const writtenPrompts: Array<string> = [];

        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          if (args.includes("--version")) return Effect.succeed(makeHandle({ stdout: "1.5.25\n" }));
          if (args.includes("models")) return Effect.succeed(makeHandle({ stdout: modelsTxt }));
          if (args.includes("/help")) return Effect.succeed(makeHandle({ stdout: helpJson }));
          if (args.includes("usage")) return Effect.succeed(makeHandle({ stdout: usageJson }));
          if (args.includes("/skills")) return Effect.succeed(makeHandle({ stdout: skillsJson }));
          return Effect.gen(function* () {
            const stdout = yield* Queue.unbounded<Uint8Array>();
            yield* Queue.offer(stdout, encoder.encode(`${initLine}\n`));
            let buffered = "";
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999_999_991),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.forEach((chunk: Uint8Array) =>
                Effect.gen(function* () {
                  buffered += decoder.decode(chunk);
                  for (;;) {
                    const nl = buffered.indexOf("\n");
                    if (nl === -1) return;
                    const text = decodeStdinLine(buffered.slice(0, nl))
                      .message.content.map((block) => block.text)
                      .join("");
                    writtenPrompts.push(text);
                    buffered = buffered.slice(nl + 1);
                    for (const line of singleTurnLines) {
                      yield* Queue.offer(stdout, encoder.encode(`${line}\n`));
                    }
                  }
                }),
              ),
              stdout: Stream.fromQueue(stdout),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          });
        });

        const home = yield* fileSystem.makeTempDirectoryScoped();
        const cwd = yield* fileSystem.makeTempDirectoryScoped();
        const instanceId = ProviderInstanceId.make("antigravityCli");
        const instance = yield* AntigravityCliDriver.create({
          instanceId,
          displayName: "Antigravity CLI",
          accentColor: undefined,
          environment: [{ name: "HOME", value: home, sensitive: false }],
          enabled: true,
          config: { enabled: true, binaryPath: "/fake/bin/agy", customModels: [] },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* instance.snapshot.refresh;
        yield* instance.snapshotForCwd?.(cwd) ?? instance.snapshot.getSnapshot;

        yield* fileSystem.makeDirectory(path.join(cwd, ".agents", "skills", "mid-session"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(cwd, ".agents", "skills", "mid-session", "SKILL.md"),
          "---\nname: mid-session\ndescription: Added mid-session\n---\n",
        );

        const threadId = ThreadId.make("thread-driver-skills");
        const sessionId = ProviderSessionId.make("session-driver-skills");
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd,
        });
        const runtime = yield* instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Stream.runForEach(runtime.events, (event) => Queue.offer(events, event)).pipe(
          Effect.ignore,
          Effect.forkScoped,
        );
        const untilTerminal = Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal") return event;
          }
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const sendPrompt = (text: string, runOrdinal: number) => {
          const runId = RunId.make(`run:${threadId}:${runOrdinal}`);
          return runtime.startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: "project:driver-test" as OrchestrationV2AppThread["projectId"],
              title: "driver test",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId,
            runOrdinal,
            providerTurnOrdinal: runOrdinal,
            attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
            rootNodeId: NodeId.make(`node:${runId}:root`),
            providerThread,
            message: {
              messageId: `message:${threadId}:${runOrdinal}` as never,
              text,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
          });
        };

        yield* sendPrompt("Use $antigravity-guide and $mid-session and $release", 1);
        yield* untilTerminal;
        assert.equal(
          writtenPrompts[0],
          "/antigravity-guide /mid-session Use /antigravity-guide and /mid-session and $release",
        );

        yield* instance.invalidateCaches ?? Effect.void;
        yield* sendPrompt("Use $antigravity-guide and $mid-session", 2);
        yield* untilTerminal;
        assert.equal(writtenPrompts[1], "/mid-session Use $antigravity-guide and /mid-session");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
