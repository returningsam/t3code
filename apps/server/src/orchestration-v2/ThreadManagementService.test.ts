import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ServerPreparePlaybookError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PlaybookService from "../playbooks/PlaybookService.ts";
import * as PlaybookSkills from "../playbooks/PlaybookSkills.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly playbooks?: Layer.Layer<PlaybookService.PlaybookService>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerPlaybooks = options?.playbooks ?? PlaybookService.layerDisabled;
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerPlaybooks)
        : Layer.mergeAll(
            layerCore,
            layerReceipts,
            layerSettings,
            layerPlaybooks,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});

const linkedPlaybookPrompt = (playbook: string) =>
  `Read [${playbook}-playbook.md](/state/${playbook}-playbook.md) and follow it. `;

it.effect("dispatch expands leading playbook commands for message and thread creation", () => {
  const projectId = ProjectId.make("project:thread-management:playbooks");
  const threadId = ThreadId.make("thread:thread-management:playbooks");
  const createdThreadId = ThreadId.make("thread:thread-management:playbooks-created");
  const prepared: Array<string> = [];
  const layer = makeLayer({
    playbooks: Layer.succeed(PlaybookService.PlaybookService, {
      prepare: ({ playbook }) =>
        Effect.sync(() => {
          prepared.push(playbook);
        }).pipe(
          Effect.andThen(
            playbook === "screenshots"
              ? Effect.fail(new ServerPreparePlaybookError({ playbook, reason: "disabled" }))
              : playbook === "coordinate"
                ? Effect.fail(
                    new ServerPreparePlaybookError({
                      playbook,
                      reason: "failed",
                      cause: new Error("disk full"),
                    }),
                  )
                : Effect.succeed({ prompt: linkedPlaybookPrompt(playbook) }),
          ),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const message = (
      id: string,
      text: string,
    ): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
      type: "message.dispatch",
      commandId: CommandId.make(`command:playbook:${id}`),
      threadId,
      messageId: MessageId.make(`message:playbook:${id}`),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:playbook:thread"),
      threadId,
      projectId,
      title: "Playbooks",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    yield* threads.dispatch(message("message", "/implement Fix #12"));

    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:playbook:create"),
      threadId: createdThreadId,
      projectId,
      title: "Review",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      initialMessage: {
        messageId: MessageId.make("message:playbook:create"),
        text: "$herd-review\nCheck #34",
        attachments: [],
      },
      createdBy: "user",
      creationSource: "web",
    });

    yield* threads.dispatch(message("disabled", "/screenshots capture login"));

    const replay = message("replay", "/implement should not re-prepare");
    yield* receipts.insertIfAbsent({
      commandId: replay.commandId,
      threadId,
      commandType: "message.dispatch",
      acceptedAt: yield* DateTime.now,
      resultSequence: 1,
      status: "accepted",
      error: null,
    });
    yield* threads.dispatch(replay);

    const failed = yield* Effect.flip(threads.dispatch(message("failed", "/coordinate batch")));
    expect(failed).toBeInstanceOf(Orchestrator.OrchestratorCommandRejectedError);
    expect(failed).toMatchObject({ cause: "Could not write the Coordinate playbook file." });

    yield* threads.dispatch(message("opted-out", "/implement follow-up"), {
      expandPlaybookCommands: false,
    });

    // The orchestrator refuses a guest message that is not pending.
    yield* Effect.exit(
      threads.dispatch({
        ...message("guest", "/coordinate ignored"),
        guestMessageId: GuestMessageId.make("guest-msg:1"),
      }),
    );

    expect(prepared).toEqual(["implement", "review", "screenshots", "coordinate"]);
    const texts = new Map(
      [
        ...(yield* orchestrator.getThreadProjection(threadId)).messages,
        ...(yield* orchestrator.getThreadProjection(createdThreadId)).messages,
      ].map((entry) => [entry.id, entry.text]),
    );
    expect(texts.get(MessageId.make("message:playbook:message"))).toBe(
      "Read [implement-playbook.md](/state/implement-playbook.md) and follow it. Fix #12",
    );
    expect(texts.get(MessageId.make("message:playbook:create"))).toBe(
      "Read [review-playbook.md](/state/review-playbook.md) and follow it.\nCheck #34",
    );
    expect(texts.get(MessageId.make("message:playbook:disabled"))).toBe(
      "/screenshots capture login",
    );
    expect(texts.get(MessageId.make("message:playbook:opted-out"))).toBe("/implement follow-up");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "dispatch leaves a playbook command to the provider's own command or skill, and to a current installed copy, which a menu pick then types",
  () => {
    const projectId = ProjectId.make("project:thread-management:shadow");
    const codexThreadId = ThreadId.make("thread:thread-management:shadow-codex");
    const claudeThreadId = ThreadId.make("thread:thread-management:shadow-claude");
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const installedCopies: Record<string, PlaybookSkills.InstalledPlaybookSkill> = {
      "/home/.claude/skills/implement/SKILL.md": { playbook: "implement", current: true },
      "/home/.claude/skills/herd-review/SKILL.md": { playbook: "review", current: false },
      "/home/.claude/skills/clean/SKILL.md": { playbook: "clean", current: true },
    };
    const layerProviders = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
        ProviderRegistry.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed([
            {
              instanceId: codexInstanceId,
              driver: "codex",
              slashCommands: [{ name: "implement", description: "Provider implement" }],
              skills: [],
              workspaceSnapshots: [
                {
                  cwd: "/repo/wt",
                  slashCommands: [{ name: "implement", description: "Provider implement" }],
                  skills: [
                    { name: "herd-review", description: "Workspace review skill" },
                    // A provider that reads Claude's skills folder but was not checked to run them.
                    { name: "clean", path: "/home/.claude/skills/clean/SKILL.md", enabled: true },
                  ],
                },
              ],
            } as never,
            {
              instanceId: claudeInstanceId,
              driver: "claudeAgent",
              // Claude lists its skills as slash commands too.
              slashCommands: [{ name: "implement" }, { name: "herd-review" }],
              skills: [
                {
                  name: "implement",
                  path: "/home/.claude/skills/implement/SKILL.md",
                  enabled: true,
                },
                {
                  name: "herd-review",
                  path: "/home/.claude/skills/herd-review/SKILL.md",
                  enabled: true,
                },
                // Uninstalled since the scan: the snapshot still marks it, the file is gone.
                {
                  name: "screenshots",
                  path: "/home/.claude/skills/screenshots/SKILL.md",
                  enabled: true,
                  t3Playbook: "screenshots",
                },
              ],
              workspaceSnapshots: [
                // A project that brings its own skill of the same name.
                {
                  cwd: "/repo/own",
                  slashCommands: [{ name: "implement" }],
                  skills: [
                    {
                      name: "implement",
                      path: "/repo/own/.claude/skills/implement/SKILL.md",
                      enabled: true,
                    },
                  ],
                },
              ],
            } as never,
          ]),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const layer = makeLayer({
      adapters: [makeStubAdapter(codexInstanceId), makeStubAdapter(claudeInstanceId)],
      playbooks: Layer.mergeAll(
        Layer.succeed(PlaybookService.PlaybookService, {
          prepare: ({ playbook }) => Effect.succeed({ prompt: linkedPlaybookPrompt(playbook) }),
        }),
        // Thread management reads only `inspect`.
        Layer.succeed(PlaybookSkills.PlaybookSkills, {
          inspect: (skillPath) => Effect.succeed(installedCopies[skillPath]),
        } as PlaybookSkills.PlaybookSkills["Service"]),
        layerProviders,
      ),
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:shadow:codex-thread"),
        threadId: codexThreadId,
        projectId,
        title: "Codex",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "t3/wt",
        worktreePath: "/repo/wt",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:shadow:claude-thread"),
        threadId: claudeThreadId,
        projectId,
        title: "Claude",
        modelSelection: { ...modelSelection, instanceId: claudeInstanceId },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const sent = [
        ["/implement custom", codexThreadId],
        ["$implement built-in", codexThreadId],
        ["$herd-review custom", codexThreadId],
        ["/herd-review built-in", codexThreadId],
        ["$clean installed elsewhere", codexThreadId],
        ["/implement installed", claudeThreadId],
        ["$implement installed", claudeThreadId],
        ["/herd-review out of date", claudeThreadId],
        ["$screenshots removed", claudeThreadId],
      ] as const;
      for (const [index, [text, threadId]] of sent.entries()) {
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:shadow:${index}`),
          threadId,
          messageId: MessageId.make(`message:shadow:${index}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      const picked: Array<string> = [];
      for (const [playbook, typed] of [
        ["implement", { sigil: "/", instanceId: claudeInstanceId, cwd: null }],
        ["implement", { sigil: "$", instanceId: claudeInstanceId, cwd: "/repo/wt" }],
        ["implement", { sigil: "$", instanceId: claudeInstanceId, cwd: "/repo/own" }],
        ["implement", undefined],
        ["review", { sigil: "/", instanceId: claudeInstanceId, cwd: null }],
        ["screenshots", { sigil: "$", instanceId: claudeInstanceId, cwd: null }],
        ["implement", { sigil: "/", instanceId: codexInstanceId, cwd: "/repo/wt" }],
        ["clean", { sigil: "$", instanceId: codexInstanceId, cwd: "/repo/wt" }],
        ["implement", { sigil: "/", instanceId: ProviderInstanceId.make("gone"), cwd: null }],
      ] as const) {
        const prepared = yield* threads.preparePlaybook(
          typed === undefined ? { playbook } : { playbook, typed },
        );
        picked.push(prepared.prompt);
      }

      expect(picked).toEqual([
        "/implement ",
        "$implement ",
        "Read [implement-playbook.md](/state/implement-playbook.md) and follow it. ",
        "Read [implement-playbook.md](/state/implement-playbook.md) and follow it. ",
        "Read [review-playbook.md](/state/review-playbook.md) and follow it. ",
        "Read [screenshots-playbook.md](/state/screenshots-playbook.md) and follow it. ",
        "Read [implement-playbook.md](/state/implement-playbook.md) and follow it. ",
        "Read [clean-playbook.md](/state/clean-playbook.md) and follow it. ",
        "Read [implement-playbook.md](/state/implement-playbook.md) and follow it. ",
      ]);
      const texts = new Map(
        [
          ...(yield* orchestrator.getThreadProjection(codexThreadId)).messages,
          ...(yield* orchestrator.getThreadProjection(claudeThreadId)).messages,
        ].map((entry) => [entry.id, entry.text]),
      );
      expect(sent.map((_, index) => texts.get(MessageId.make(`message:shadow:${index}`)))).toEqual([
        "/implement custom",
        "Read [implement-playbook.md](/state/implement-playbook.md) and follow it. built-in",
        "$herd-review custom",
        "Read [review-playbook.md](/state/review-playbook.md) and follow it. built-in",
        "Read [clean-playbook.md](/state/clean-playbook.md) and follow it. installed elsewhere",
        "/implement installed",
        "$implement installed",
        "Read [review-playbook.md](/state/review-playbook.md) and follow it. out of date",
        "Read [screenshots-playbook.md](/state/screenshots-playbook.md) and follow it. removed",
      ]);
    }).pipe(Effect.provide(layer));
  },
);
