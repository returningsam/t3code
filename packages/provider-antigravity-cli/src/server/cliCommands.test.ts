import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type ServerProviderSkill,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ANTIGRAVITY_CLI_PROVIDER, withAntigravityCliCommands } from "./cliCommands.ts";
import { AGY_SIGNED_OUT_MESSAGE, parseAgyModels } from "./protocol.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const encoder = new TextEncoder();
const INSTANCE_ID = ProviderInstanceId.make("antigravityCli");
const THREAD_ID = ThreadId.make("thread-cli-commands");
const SESSION_ID = ProviderSessionId.make("session-cli-commands");

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(
      yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)),
    );
  });

const makeHandle = (output: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  exitDeferred?: Deferred.Deferred<ChildProcessSpawner.ExitCode>;
  onKill?: () => Effect.Effect<void>;
}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(999_999_992),
    exitCode: output.exitDeferred
      ? Deferred.await(output.exitDeferred)
      : Effect.succeed(ChildProcessSpawner.ExitCode(output.exitCode ?? 0)),
    isRunning: Effect.succeed(output.exitDeferred !== undefined),
    kill: () => output.onKill?.() ?? Effect.void,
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

const dummyCapabilities = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    supportsNativeResume: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "weak",
    nativeRequestIds: "weak",
  },
} satisfies OrchestrationV2ProviderCapabilities;

function makeBaseAdapter() {
  const startedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
  const steeredTurns: Array<ProviderAdapter.ProviderAdapterV2SteerInput> = [];
  const interruptedTurns: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
  let baseEventsQueue:
    | Queue.Queue<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | import("effect/Cause").Done
      >
    | undefined;

  const adapter = ProviderAdapter.ProviderAdapterV2.of({
    instanceId: INSTANCE_ID,
    driver: ANTIGRAVITY_CLI_PROVIDER,
    checksVersionAtHandshake: true,
    getCapabilities: () => Effect.succeed(dummyCapabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: Effect.fn("BaseStub.openSession")(function* (input) {
      const now = yield* DateTime.now;
      const queue = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | import("effect/Cause").Done
      >();
      baseEventsQueue = queue;
      yield* Effect.addFinalizer(() => Queue.end(queue));
      const providerSession: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: ANTIGRAVITY_CLI_PROVIDER,
        providerInstanceId: INSTANCE_ID,
        status: "ready",
        cwd: input.runtimePolicy.cwd ?? "/tmp",
        model: input.modelSelection.model,
        capabilities: dummyCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const providerThread: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("provider-thread:base"),
        driver: ANTIGRAVITY_CLI_PROVIDER,
        providerInstanceId: INSTANCE_ID,
        providerSessionId: input.providerSessionId,
        appThreadId: input.threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ANTIGRAVITY_CLI_PROVIDER,
          nativeId: "native-conv-1",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      return {
        instanceId: INSTANCE_ID,
        driver: ANTIGRAVITY_CLI_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession,
        events: Stream.fromQueue(queue),
        ensureThread: () => Effect.succeed(providerThread),
        resumeThread: (args) => Effect.succeed(args.providerThread),
        startTurn: (turnInput) =>
          Effect.sync(() => {
            startedTurns.push(turnInput);
          }),
        steerTurn: (steerInput) =>
          Effect.sync(() => {
            steeredTurns.push(steerInput);
          }),
        interruptTurn: (interruptInput) =>
          Effect.sync(() => {
            interruptedTurns.push(interruptInput);
          }),
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: (args) =>
          Effect.succeed({
            providerThread: args.providerThread,
            messages: [],
            runtimeRequests: [],
          }),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };
    }),
  });

  return {
    adapter,
    startedTurns,
    steeredTurns,
    interruptedTurns,
    emitBaseEvent: (event: ProviderAdapter.ProviderAdapterV2Event) =>
      baseEventsQueue ? Queue.offer(baseEventsQueue, event).pipe(Effect.asVoid) : Effect.void,
  };
}

const makeTurnInput = Effect.fn("makeTurnInput")(function* (args: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly text: string;
  readonly runOrdinal: number;
  readonly model?: string;
  readonly effort?: string;
}) {
  const now = yield* DateTime.now;
  const runId = RunId.make(`run:${THREAD_ID}:${args.runOrdinal}`);
  const modelSelection = {
    instanceId: INSTANCE_ID,
    model: args.model ?? "default",
    ...(args.effort === undefined ? {} : { options: [{ id: "effort", value: args.effort }] }),
  };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/tmp",
  });
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: THREAD_ID,
      projectId: "project:cli-commands-test" as OrchestrationV2AppThread["projectId"],
      title: "cli commands test",
      providerInstanceId: INSTANCE_ID,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: THREAD_ID,
    runId,
    runOrdinal: args.runOrdinal,
    providerTurnOrdinal: args.runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread: args.providerThread,
    message: {
      messageId: MessageId.make(`message:${THREAD_ID}:${args.runOrdinal}`),
      text: args.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
  } satisfies ProviderAdapter.ProviderAdapterV2TurnInput;
});

describe("withAntigravityCliCommands", () => {
  it.effect(
    "runs /usage and /quota via agy --print, refreshes usage limits, and skips the base ACP session",
    () =>
      Effect.gen(function* () {
        const usageJson = yield* readFixture("usage.json");
        const models = parseAgyModels(yield* readFixture("models.txt"));
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const appliedLimits: Array<ServerProviderUsageLimits["windows"]> = [];

        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          spawnedArgs.push(args);
          return Effect.succeed(makeHandle({ stdout: usageJson }));
        });

        const base = makeBaseAdapter();
        const wrapped = yield* withAntigravityCliCommands(base.adapter, {
          settings: { enabled: true, binaryPath: "/fake/bin/agy", customModels: [] },
          environment: {},
          models: Effect.succeed(models),
          discoverSkills: () => Effect.succeed([]),
          onUsageLimits: (limits) =>
            Effect.sync(() => {
              appliedLimits.push(limits.windows);
            }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        assert.equal(wrapped.checksVersionAtHandshake, true);
        const session = yield* wrapped.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "opus-5.5" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Stream.runForEach(session.events, (event) => Queue.offer(events, event)).pipe(
          Effect.ignore,
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId: THREAD_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "opus-5.5" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        });

        yield* session.startTurn(
          yield* makeTurnInput({
            providerThread,
            text: "/quota",
            runOrdinal: 1,
            model: "opus-5.5",
            effort: "max",
          }),
        );

        const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          collected.push(event);
          if (event.type === "turn.terminal") break;
        }

        assert.equal(base.startedTurns.length, 0);
        assert.deepEqual(spawnedArgs[0], [
          "--print",
          "/quota",
          "--output-format",
          "json",
          "--model",
          "opus-5.5",
          "--effort",
          "max",
        ]);
        assert.equal(appliedLimits.length, 1);
        assert.equal(appliedLimits[0]?.length, 3);
        const messageEvent = collected.find((event) => event.type === "message.updated");
        assert.isDefined(messageEvent);
        if (messageEvent?.type === "message.updated") {
          assert.include(messageEvent.message.text, "| Gemini Pro |");
        }
        const terminal = collected.find((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.status, "completed");
          assert.equal(terminal.promptDropped, true);
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "handles empty /agents output, signed-out errors, and truncated /usage JSON cleanly",
    () =>
      Effect.gen(function* () {
        let mode: "empty" | "signed-out" | "truncated" = "empty";
        const spawner = ChildProcessSpawner.make(() => {
          if (mode === "empty") return Effect.succeed(makeHandle({ stdout: "" }));
          if (mode === "signed-out") {
            return Effect.succeed(
              makeHandle({ stderr: "Error: Please sign in first.\n", exitCode: 1 }),
            );
          }
          return Effect.succeed(makeHandle({ stdout: "x".repeat(1_048_577), exitCode: 0 }));
        });

        const base = makeBaseAdapter();
        const wrapped = yield* withAntigravityCliCommands(base.adapter, {
          settings: { enabled: true, binaryPath: "/fake/bin/agy", customModels: [] },
          environment: {},
          models: Effect.succeed([]),
          discoverSkills: () => Effect.succeed([]),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const session = yield* wrapped.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Stream.runForEach(session.events, (event) => Queue.offer(events, event)).pipe(
          Effect.ignore,
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId: THREAD_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        });

        const collectTurn = Effect.gen(function* () {
          const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            collected.push(event);
            if (event.type === "turn.terminal") return collected;
          }
        });

        yield* session.startTurn(
          yield* makeTurnInput({ providerThread, text: "/agents", runOrdinal: 1 }),
        );
        const emptyEvents = yield* collectTurn;
        const emptyMsg = emptyEvents.find((event) => event.type === "message.updated");
        assert.equal(
          emptyMsg?.type === "message.updated" ? emptyMsg.message.text : undefined,
          "No custom agents configured.",
        );

        mode = "signed-out";
        yield* session.startTurn(
          yield* makeTurnInput({ providerThread, text: "/credits", runOrdinal: 2 }),
        );
        const signedOutEvents = yield* collectTurn;
        const signedOutTerminal = signedOutEvents.find((event) => event.type === "turn.terminal");
        assert.equal(
          signedOutTerminal?.type === "turn.terminal" ? signedOutTerminal.status : undefined,
          "failed",
        );
        assert.equal(
          signedOutTerminal?.type === "turn.terminal"
            ? signedOutTerminal.failure?.message
            : undefined,
          AGY_SIGNED_OUT_MESSAGE,
        );

        mode = "truncated";
        yield* session.startTurn(
          yield* makeTurnInput({ providerThread, text: "/usage", runOrdinal: 3 }),
        );
        const truncatedEvents = yield* collectTurn;
        const truncatedTerminal = truncatedEvents.find((event) => event.type === "turn.terminal");
        assert.equal(
          truncatedTerminal?.type === "turn.terminal" ? truncatedTerminal.status : undefined,
          "failed",
        );
        assert.include(
          truncatedTerminal?.type === "turn.terminal"
            ? (truncatedTerminal.failure?.message ?? "")
            : "",
          "exceeded the size limit",
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "interrupts active CLI command, rejects steering during CLI command, and rewrites $skills on base steers",
    () =>
      Effect.gen(function* () {
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        let killed = false;
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeHandle({
              exitDeferred,
              onKill: () => {
                killed = true;
                return Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(130)).pipe(
                  Effect.asVoid,
                );
              },
            }),
          ),
        );

        const base = makeBaseAdapter();
        const skills: ReadonlyArray<ServerProviderSkill> = [
          { name: "deploy", path: "/tmp/deploy/SKILL.md", scope: "project", enabled: true },
        ];
        const wrapped = yield* withAntigravityCliCommands(base.adapter, {
          settings: { enabled: true, binaryPath: "/fake/bin/agy", customModels: [] },
          environment: {},
          models: Effect.succeed([]),
          discoverSkills: () => Effect.succeed(skills),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const session = yield* wrapped.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* Stream.runForEach(session.events, (event) => Queue.offer(events, event)).pipe(
          Effect.ignore,
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId: THREAD_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        });

        yield* session.startTurn(
          yield* makeTurnInput({ providerThread, text: "/help", runOrdinal: 1 }),
        );
        const startedTurnEvent = yield* Queue.take(events);
        assert.equal(startedTurnEvent.type, "provider_turn.updated");
        const cliTurnId =
          startedTurnEvent.type === "provider_turn.updated"
            ? startedTurnEvent.providerTurn.id
            : ProviderTurnId.make("missing");

        // Concurrent turn start is refused before prompt.
        const concurrent = yield* Effect.result(
          session.startTurn(yield* makeTurnInput({ providerThread, text: "hello", runOrdinal: 2 })),
        );
        assert.isTrue(Result.isFailure(concurrent));
        if (
          Result.isFailure(concurrent) &&
          concurrent.failure._tag === "ProviderAdapterTurnStartError"
        ) {
          assert.equal(concurrent.failure.refusedBeforePrompt, true);
        }

        // Steering a CLI command turn fails as unsupported.
        const steerCli = yield* Effect.result(
          session.steerTurn({
            threadId: THREAD_ID,
            runId: RunId.make(`run:${THREAD_ID}:1`),
            providerThread,
            providerTurnId: cliTurnId,
            message: {
              messageId: MessageId.make("msg-steer-cli"),
              text: "steer",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          }),
        );
        assert.isTrue(Result.isFailure(steerCli));
        if (Result.isFailure(steerCli)) {
          assert.equal(steerCli.failure._tag, "ProviderAdapterSteerRunUnsupportedError");
        }

        // Interrupting the CLI command kills the child and settles as interrupted.
        yield* session.interruptTurn({
          providerThread,
          providerTurnId: cliTurnId,
        });
        assert.isTrue(killed);
        let interruptedTerminal: ProviderAdapter.ProviderAdapterV2Event | undefined;
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") {
            interruptedTerminal = event;
            break;
          }
        }
        assert.equal(
          interruptedTerminal?.type === "turn.terminal" ? interruptedTerminal.status : undefined,
          "interrupted",
        );

        // Steering a base ACP turn rewrites $skill mentions and delegates to baseSession.
        const baseTurnId = ProviderTurnId.make("provider-turn:base-1");
        yield* session.steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make(`run:${THREAD_ID}:base-1`),
          providerThread,
          providerTurnId: baseTurnId,
          message: {
            messageId: MessageId.make("msg-steer-base"),
            text: "please run $deploy now",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        assert.equal(base.steeredTurns.length, 1);
        assert.equal(base.steeredTurns[0]?.message.text, "/deploy please run /deploy now");

        // Interrupting a base ACP turn delegates to baseSession.
        yield* session.interruptTurn({
          providerThread,
          providerTurnId: baseTurnId,
        });
        assert.equal(base.interruptedTurns.length, 1);
        assert.equal(base.interruptedTurns[0]?.providerTurnId, baseTurnId);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects openSession when disabled", () =>
    Effect.gen(function* () {
      const base = makeBaseAdapter();
      const wrapped = yield* withAntigravityCliCommands(base.adapter, {
        settings: { enabled: false, binaryPath: "/fake/bin/agy", customModels: [] },
        environment: {},
        models: Effect.succeed([]),
        discoverSkills: () => Effect.succeed([]),
      });
      const opened = yield* Effect.result(
        wrapped.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: { instanceId: INSTANCE_ID, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          }),
        }),
      );
      assert.isTrue(Result.isFailure(opened));
      if (Result.isFailure(opened)) {
        assert.equal(opened.failure._tag, "ProviderAdapterOpenSessionError");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
