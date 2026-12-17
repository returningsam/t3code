import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ModelSelection,
  type PrOutcomeRecordInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PullRequestDetail,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import * as PlaybookService from "../playbooks/PlaybookService.ts";
import * as PrOutcomes from "../prOutcomes/PrOutcomes.ts";
import * as PrOutcomeStore from "../prOutcomes/PrOutcomeStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { playbooks, prOutcomes } from "./stepServices.ts";
import { step, workflow, type WorkflowDefinition } from "./workflow.ts";
import { type AgentResult, type AgentTurn, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import { pullRequestReferenceOf, unavailable, WorkflowForge } from "./WorkflowForge.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import { noteReference } from "./runReferences.ts";

const BUILT_IN_WORKFLOWS_DIR = `${import.meta.dirname}/../../../../packages/t3-workflows/workflows`;

const runWorkflowMigrations = Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
  Effect.andThen(WorkflowRunTagsMigration),
  Effect.andThen(WorkflowMailSenderMigration),
  Effect.andThen(WorkflowPoolsMigration),
  Effect.andThen(WorkflowRunSubjectMigration),
  Effect.andThen(WorkflowOpenedRunReceiptsMigration),
  Effect.andThen(WorkflowRunTagIndexMigration),
  Effect.andThen(WorkflowRunResultPreviewsMigration),
);

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: "claudeAgent" | "codex";
  readonly model: string;
  readonly effortOptionId: "effort" | "reasoningEffort";
  readonly usedPercent: number;
  readonly resetsAt: string;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  displayName: input.instanceId,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [
    {
      slug: input.model,
      name: input.model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: input.effortOptionId,
            label: "Effort",
            type: "select",
            options: [
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
    },
  ],
  usageLimits: {
    checkedAt: "2026-12-01T00:00:00.000Z",
    windows: [
      {
        id: "5h",
        label: "5h",
        kind: "session",
        usedPercent: input.usedPercent,
        resetsAt: input.resetsAt,
        windowDurationMins: 300,
      },
    ],
  },
  slashCommands: [],
  skills: [],
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "workflow runtime extensions and Coordinate workflow",
  (it) => {
    it.effect(
      "WorkflowAgentThreads routes routingRole only while worktreeWorkflowEnabled is on and exposes resolved model metadata",
      () =>
        Effect.gen(function* () {
          const projectId = ProjectId.make("proj-route");
          const launchedSelections: Array<ModelSelection> = [];
          const launchedThreads = new Map<
            string,
            {
              readonly modelSelection: ModelSelection;
              readonly runId: RunId;
              readonly messageId: string;
            }
          >();
          const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            makeProvider({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              model: "claude-opus-4-7",
              effortOptionId: "effort",
              usedPercent: 60,
              resetsAt: "2099-01-01T00:00:00.000Z",
            }),
            makeProvider({
              instanceId: "codex",
              driver: "codex",
              model: "gpt-5.4",
              effortOptionId: "reasoningEffort",
              usedPercent: 18,
              resetsAt: "2099-01-01T00:00:00.000Z",
            }),
          ]);

          const settingsLayer = ServerSettingsService.layerTest();
          const testLayer = WorkflowAgentThreads.layer.pipe(
            Layer.provideMerge(settingsLayer),
            Layer.provide(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.sync(() => {
                    const existing = launchedThreads.get(threadId);
                    return existing === undefined
                      ? null
                      : ({
                          id: threadId,
                          modelSelection: existing.modelSelection,
                          deletedAt: null,
                        } as never);
                  }),
                hasReceipt: (commandId) => Effect.succeed(launchedThreads.has(commandId)),
              }),
            ),
            Layer.provide(
              Layer.mock(ThreadLaunch.ThreadLaunchService)({
                launch: (launchInput) =>
                  Effect.sync(() => {
                    const threadId =
                      launchInput.threadId ??
                      ThreadId.make(`thread-${launchedSelections.length + 1}`);
                    const existing = launchedThreads.get(threadId);
                    if (existing !== undefined) {
                      return {
                        threadId,
                        resumed: true,
                        projection: {
                          thread: { modelSelection: existing.modelSelection },
                          runs: [
                            {
                              id: existing.runId,
                              userMessageId: existing.messageId,
                            },
                          ],
                        },
                      } as never;
                    }
                    launchedSelections.push(launchInput.modelSelection);
                    const runId = RunId.make(`run-${launchedSelections.length}`);
                    const messageId = launchInput.initialMessage?.messageId ?? "";
                    launchedThreads.set(threadId, {
                      modelSelection: launchInput.modelSelection,
                      runId,
                      messageId,
                    });
                    return {
                      threadId,
                      resumed: false,
                      projection: {
                        thread: { modelSelection: launchInput.modelSelection },
                        runs: [
                          {
                            id: runId,
                            userMessageId: messageId || null,
                          },
                        ],
                      },
                    } as never;
                  }),
              }),
            ),
            Layer.provide(
              Layer.mock(ProjectService.ProjectService)({
                getById: (id) =>
                  Effect.succeedSome({
                    id,
                    title: "app",
                    workspaceRoot: "/work/app",
                    defaultModelSelection: {
                      instanceId: ProviderInstanceId.make("claudeAgent"),
                      model: "claude-opus-4-7",
                    },
                  } as never),
              }),
            ),
            Layer.provide(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Ref.get(providersRef),
              }),
            ),
            Layer.provide(
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                list: () =>
                  Effect.succeed([
                    ProviderInstanceId.make("claudeAgent"),
                    ProviderInstanceId.make("codex"),
                  ]),
              }),
            ),
            Layer.provide(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-local")),
              }),
            ),
            Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
            Layer.provide(Layer.mock(ThreadIssueService.ThreadIssueService)({})),
            Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(false) })),
            Layer.provide(Layer.mock(PeerMcpClient.PeerMcpClient)({})),
          );

          yield* Effect.gen(function* () {
            const settings = yield* ServerSettingsService;
            const agents = yield* WorkflowAgents;
            yield* settings.updateSettings({
              worktreeWorkflowEnabled: true,
              agentUsageLimitsVisible: true,
              agentRouting: {
                ...DEFAULT_SERVER_SETTINGS.agentRouting,
                roles: {
                  ...DEFAULT_SERVER_SETTINGS.agentRouting.roles,
                  "implementer-high": {
                    followCaller: true,
                    candidates: [
                      { provider: "claudeAgent", model: "claude-opus-4-7", effort: "high" },
                      { provider: "codex", model: "gpt-5.4", effort: "high" },
                    ],
                  },
                },
              },
            });

            const baseInput = {
              origin: { runId: "run-1", workflow: "coordinate", step: "implement-0" },
              title: "P1: Fix bug",
              prompt: "Implement the fix.",
              project: projectId,
              outputSchema: undefined,
              model: undefined,
              environment: undefined,
              thread: undefined,
            };

            // On: picks candidate with higher headroom (codex 82% left vs claude 40% left).
            const routed = yield* agents.start({
              ...baseInput,
              key: "k-routed",
              routingRole: "implementer-high",
            });
            assert.equal(routed.model?.providerInstanceId, "codex");
            assert.equal(routed.model?.model, "gpt-5.4");
            assert.equal(routed.model?.effort, "high");
            assert.equal(routed.model?.routingRole, "implementer-high");
            assert.equal(routed.model?.routingReason, "headroom_gap");
            assert.equal(routed.model?.headroom?.["codex:gpt-5.4"]?.left, 82);
            assert.equal(routed.model?.headroom?.["claudeAgent:claude-opus-4-7"]?.left, 40);

            // Off (toggled live without rebuilding layers): ignores routingRole and uses project default.
            yield* settings.updateSettings({ worktreeWorkflowEnabled: false });
            const offTurn = yield* agents.start({
              ...baseInput,
              key: "k-off",
              routingRole: "implementer-high",
            });
            assert.equal(offTurn.model?.providerInstanceId, "claudeAgent");
            assert.equal(offTurn.model?.model, "claude-opus-4-7");
            assert.isUndefined(offTurn.model?.routingRole);
            assert.isUndefined(offTurn.model?.routingReason);

            // Explicit model wins over routingRole even when worktreeWorkflowEnabled is on.
            yield* settings.updateSettings({ worktreeWorkflowEnabled: true });
            const explicitTurn = yield* agents.start({
              ...baseInput,
              key: "k-explicit",
              routingRole: "implementer-high",
              model: {
                instanceId: "claudeAgent",
                model: "claude-opus-4-7",
                options: [{ id: "effort", value: "medium" }],
              },
            });
            assert.equal(explicitTurn.model?.providerInstanceId, "claudeAgent");
            assert.equal(explicitTurn.model?.effort, "medium");
            assert.equal(explicitTurn.model?.routingReason, "explicit_target");

            // All candidates under hard usage floor fails cleanly with WorkflowAgentError.
            yield* Ref.set(providersRef, [
              makeProvider({
                instanceId: "claudeAgent",
                driver: "claudeAgent",
                model: "claude-opus-4-7",
                effortOptionId: "effort",
                usedPercent: 98,
                resetsAt: "2099-01-01T00:00:00.000Z",
              }),
              makeProvider({
                instanceId: "codex",
                driver: "codex",
                model: "gpt-5.4",
                effortOptionId: "reasoningEffort",
                usedPercent: 99,
                resetsAt: "2099-01-01T00:00:00.000Z",
              }),
            ]);
            const floorError = yield* agents
              .start({
                ...baseInput,
                key: "k-floor",
                routingRole: "implementer-high",
              })
              .pipe(Effect.flip);
            assert.include(floorError.reason.toLowerCase(), "floor");

            // Replaying an already-accepted start recovers the original thread without re-routing
            // even when providers are now below the usage floor.
            const replayed = yield* agents.start({
              ...baseInput,
              key: "k-routed",
              routingRole: "implementer-high",
            });
            assert.equal(replayed.threadId, routed.threadId);
            assert.equal(replayed.model?.providerInstanceId, "codex");
            assert.equal(replayed.model?.model, "gpt-5.4");
            assert.isUndefined(replayed.model?.routingRole);
            assert.isUndefined(replayed.model?.headroom);

            // Workspace-scoped models and custom reasoning option descriptors (including aliases) work.
            yield* Ref.set(providersRef, [
              {
                ...makeProvider({
                  instanceId: "codex",
                  driver: "codex",
                  model: "gpt-5.4",
                  effortOptionId: "reasoningEffort",
                  usedPercent: 10,
                  resetsAt: "2099-01-01T00:00:00.000Z",
                }),
                models: [],
                workspaceSnapshots: [
                  {
                    cwd: "/work/app",
                    checkedAt: "2026-12-01T00:00:00.000Z",
                    slashCommands: [],
                    skills: [],
                    models: [
                      {
                        slug: "workspace-pro",
                        aliases: ["ws-alias"],
                        name: "Workspace Pro",
                        isCustom: true,
                        capabilities: {
                          optionDescriptors: [
                            {
                              id: "thought_level",
                              label: "Thinking",
                              type: "select",
                              role: "reasoning",
                              options: [{ id: "high", label: "High", isDefault: true }],
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            ]);
            const wsAliasTurn = yield* agents.start({
              ...baseInput,
              key: "k-ws-alias",
              model: {
                instanceId: "codex",
                model: "ws-alias",
                options: [{ id: "thought_level", value: "high" }],
              },
            });
            assert.equal(wsAliasTurn.model?.effort, "high");
          }).pipe(Effect.provide(testLayer));
        }),
    );

    it.effect(
      "playbooks.prepare and prOutcomes.record read worktreeWorkflowEnabled fresh on every call",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wf-step-services-" });
          const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
          yield* Effect.provide(runWorkflowMigrations, database);

          const ProbeResult = Schema.Struct({
            playbookOk: Schema.Boolean,
            playbookPrompt: Schema.optional(Schema.String),
            playbookReason: Schema.optional(Schema.String),
            outcomeOk: Schema.Boolean,
            outcomeReason: Schema.optional(Schema.String),
          });

          const probe = workflow(
            "probe-services",
            { version: 1, payload: Schema.Struct({}), returns: ProbeResult },
            Effect.fn(function* () {
              const prepared = yield* step.try(
                "prep",
                { returns: Schema.Struct({ prompt: Schema.String }) },
                Effect.gen(function* () {
                  if (yield* SqlClient.SafeIntegers) {
                    return yield* Effect.fail("SafeIntegers leaked into playbooks.prepare");
                  }
                  return yield* playbooks.prepare("implement");
                }),
              );
              const recorded = yield* step.try(
                "rec",
                { returns: Schema.Struct({ ts: Schema.String }) },
                Effect.gen(function* () {
                  if (yield* SqlClient.SafeIntegers) {
                    return yield* Effect.fail("SafeIntegers leaked into prOutcomes.record");
                  }
                  return yield* prOutcomes.record({
                    type: "dispatch",
                    repo: "acme/app",
                    pr_key: "P1",
                    coordinator_provider: "workflow",
                    chosen_provider: "codex",
                    chosen_model: "gpt-5.4",
                  });
                }),
              );
              return {
                playbookOk: prepared.outcome === "done",
                ...(prepared.outcome === "done"
                  ? { playbookPrompt: prepared.value.prompt }
                  : { playbookReason: prepared.reason }),
                outcomeOk: recorded.outcome === "done",
                ...(recorded.outcome === "done" ? {} : { outcomeReason: recorded.reason }),
              };
            }),
          );

          const configLayer = ServerConfig.layerTest(home, { prefix: "t3-wf-services-cfg-" });
          const settingsLayer = ServerSettingsService.layerTest();
          const playbooksLayer = PlaybookService.layer.pipe(
            Layer.provideMerge(settingsLayer),
            Layer.provideMerge(configLayer),
          );
          const outcomesLayer = PrOutcomes.layer.pipe(
            Layer.provide(
              PrOutcomeStore.layerFile({ wtMetricsPath: path.join(home, "no-wt.jsonl") }),
            ),
            Layer.provideMerge(settingsLayer),
            Layer.provideMerge(configLayer),
          );
          const engineLayer = WorkflowEngine.layer([probe]).pipe(
            Layer.provide(Layer.mock(WorkflowAgents)({})),
            Layer.provideMerge(playbooksLayer),
            Layer.provideMerge(outcomesLayer),
            Layer.provide(database),
          );

          yield* Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const settings = yield* ServerSettingsService;
            const outcomes = yield* PrOutcomes.PrOutcomes;
            const config = yield* ServerConfig.ServerConfig;

            // Off by default: both step services fail cleanly.
            const offRun = yield* workflows.start("probe-services", {}, { idempotencyKey: "off" });
            const offDone = yield* workflows.waitFor(offRun.runId, (r) => r.status === "completed");
            const offVal = offDone.result as typeof ProbeResult.Type;
            assert.isFalse(offVal.playbookOk);
            assert.isFalse(offVal.outcomeOk);

            // Toggle on: both succeed, playbook is written into stateDir/playbooks, outcome recorded.
            yield* settings.updateSettings({ worktreeWorkflowEnabled: true });
            const onRun = yield* workflows.start("probe-services", {}, { idempotencyKey: "on" });
            const onDone = yield* workflows.waitFor(onRun.runId, (r) => r.status === "completed");
            const onVal = onDone.result as typeof ProbeResult.Type;
            assert.isTrue(onVal.playbookOk);
            assert.include(onVal.playbookPrompt ?? "", path.join(config.stateDir, "playbooks"));
            assert.isTrue(onVal.outcomeOk);

            const report = yield* outcomes.readReport({ days: 7 });
            assert.equal(report.counts.dispatches, 1);

            // Toggle only the implement playbook off: playbooks.prepare fails while prOutcomes succeeds.
            yield* settings.updateSettings({ playbooks: { implement: { enabled: false } } });
            const noImplRun = yield* workflows.start(
              "probe-services",
              {},
              { idempotencyKey: "no-impl" },
            );
            const noImplDone = yield* workflows.waitFor(
              noImplRun.runId,
              (r) => r.status === "completed",
            );
            const noImplVal = noImplDone.result as typeof ProbeResult.Type;
            assert.isFalse(noImplVal.playbookOk);
            assert.isTrue(noImplVal.outcomeOk);
          }).pipe(Effect.provide(engineLayer));
        }),
    );

    it.effect(
      "loads real built-in coordinate.ts only when worktreeWorkflowEnabled is on and runs end-to-end",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coord-e2e-" });
          const userDir = path.join(home, "workflows");
          yield* fs.makeDirectory(userDir);
          const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
          yield* Effect.provide(runWorkflowMigrations, database);

          // 1. Verify worktreeWorkflowEnabled: false does NOT load built-in coordinate.ts.
          const offRuntime = yield* WorkflowRuntime.make(
            Effect.succeed((definitions: ReadonlyArray<WorkflowDefinition>) =>
              WorkflowEngine.layer(definitions).pipe(
                Layer.provide(Layer.mock(WorkflowAgents)({})),
                Layer.provide(database),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
            userDir,
            Effect.succeed(false),
            BUILT_IN_WORKFLOWS_DIR,
            { enabled: Effect.succeed(false), changes: Stream.empty },
          );
          const offDefs = yield* Effect.provide(
            Effect.flatMap(WorkflowRuntime.WorkflowDefinitions, (defs) => defs.read),
            Layer.succeedContext(offRuntime),
          );
          const offWorkflows = offDefs.files.flatMap((file) => file.workflows);
          assert.isFalse(offWorkflows.includes("coordinate@1"));
          assert.isFalse(offWorkflows.includes("coordinate-pr@1"));

          // 2. Verify worktreeWorkflowEnabled: true loads real coordinate.ts cleanly and runs end-to-end.
          const startedCalls: Array<{
            readonly step: string;
            readonly thread: string | undefined;
            readonly routingRole: string | undefined;
            readonly workspace: unknown;
            readonly prompt: string;
          }> = [];
          const preparedPlaybooks: Array<string> = [];
          const recordedOutcomes: Array<PrOutcomeRecordInput> = [];
          const prActions: Array<string> = [];
          const resultQuietMillis = new Map<string, number | undefined>();

          let turnCounter = 0;
          const turnOutputs = new Map<string, AgentResult>();
          const prRunIdDeferred = yield* Deferred.make<string>();
          const storeDeferred = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
          const storeLayer = Layer.effect(
            WorkflowStore.WorkflowStore,
            WorkflowStore.make.pipe(Effect.tap((store) => Deferred.succeed(storeDeferred, store))),
          );
          const waitForQuestion = (
            workflows: Workflows.Workflows["Service"],
            targetRunId: string,
            predicate: (q: Workflows.WorkflowQuestion) => boolean,
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                const storeInstance = yield* Deferred.await(storeDeferred);
                const changes = yield* PubSub.subscribe(storeInstance.changes);
                while (true) {
                  const found = (yield* workflows.questions).find(predicate);
                  if (found !== undefined) return found;
                  const detail = yield* workflows.get(targetRunId);
                  if (
                    detail.run.status === "paused" ||
                    detail.run.status === "stopped" ||
                    detail.run.status === "completed" ||
                    detail.run.status === "cancelled"
                  ) {
                    return yield* Effect.die(
                      `Run ${targetRunId} reached ${detail.run.status} while waiting for question: ${detail.run.detail ?? ""} (steps: ${JSON.stringify(detail.steps.map((s) => [s.name, s.status, s.detail]))})`,
                    );
                  }
                  yield* Effect.repeat(PubSub.take(changes), {
                    until: (changed) => changed === targetRunId,
                  });
                }
              }),
            );
          const waitForStepWaiting = (
            workflows: Workflows.Workflows["Service"],
            targetRunId: string,
            stepName: string,
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                const storeInstance = yield* Deferred.await(storeDeferred);
                const changes = yield* PubSub.subscribe(storeInstance.changes);
                while (true) {
                  const detail = yield* workflows.get(targetRunId);
                  if (
                    detail.run.status === "waiting" &&
                    detail.steps.some(
                      (stepRow) => stepRow.name === stepName && stepRow.status === "running",
                    )
                  ) {
                    return;
                  }
                  if (
                    detail.questions.length > 0 ||
                    detail.run.status === "paused" ||
                    detail.run.status === "stopped" ||
                    detail.run.status === "completed" ||
                    detail.run.status === "cancelled"
                  ) {
                    return yield* Effect.die(
                      `Run ${targetRunId} reached ${detail.run.status} (questions: ${JSON.stringify(detail.questions.map((q) => q.name))}) while waiting for step ${stepName}: ${detail.run.detail ?? ""} (steps: ${JSON.stringify(detail.steps.map((s) => [s.name, s.status, s.detail]))})`,
                    );
                  }
                  yield* Effect.repeat(PubSub.take(changes), {
                    until: (changed) => changed === targetRunId,
                  });
                }
              }),
            );
          const questionBodyOf = (question: Workflows.WorkflowQuestion): string => {
            const req = question.request;
            if (typeof req !== "object" || req === null || Array.isArray(req) || !("data" in req)) {
              return "";
            }
            const data = req.data;
            if (
              typeof data !== "object" ||
              data === null ||
              Array.isArray(data) ||
              !("body" in data)
            ) {
              return "";
            }
            return typeof data.body === "string" ? data.body : "";
          };

          const prUrl = "https://github.com/acme/app/pull/101";
          const prState = {
            state: "open" as "open" | "closed" | "merged",
            isDraft: true,
            mergeability: "mergeable" as "mergeable" | "conflicting" | "unknown",
            headSha: "sha-1",
            checks: [
              {
                name: "unit-tests",
                status: "failure" as "failure" | "success" | "pending",
                description: "timeout assertion failed",
                url: "https://github.com/acme/app/actions/runs/1",
              },
            ],
          };

          const fakeAgents = WorkflowAgents.of({
            start: (input) =>
              Effect.gen(function* () {
                turnCounter += 1;
                const turnId = `turn-${turnCounter}`;
                startedCalls.push({
                  step: input.origin.step,
                  thread: input.thread,
                  routingRole: input.routingRole,
                  workspace: input.launch?.workspace,
                  prompt: input.prompt,
                });

                if (input.origin.step === "plan-0") {
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Initial plan ready.",
                    output: {
                      repo: "acme/app",
                      defaultBaseBranch: "main",
                      summary: "Initial plan for #42.",
                      nonPrItems: [],
                      prs: [
                        {
                          key: "P1",
                          title: "Fix login bug",
                          summary: "Handle timeout cleanly.",
                          issues: ["https://github.com/acme/app/issues/42"],
                          trailer: "Closes #42",
                          touches: "src/auth.ts",
                          baseBranch: "main",
                          dependsOn: [],
                          effort: "high",
                          inScope: "Retry timeout cleanly",
                          outOfScope: "UI redesign",
                          settled: "Use exponential backoff",
                          verificationCommand: "pnpm test src/auth.test.ts",
                          notes: "",
                        },
                      ],
                    },
                  });
                  return {
                    threadId: "thread-planner",
                    turnId,
                    model: {
                      providerInstanceId: "claudeAgent",
                      model: "claude-opus-4-7",
                      effort: "high",
                      routingRole: "implementer-high",
                      routingReason: "default",
                    },
                  } satisfies AgentTurn;
                }

                if (input.origin.step === "plan-1") {
                  assert.equal(input.thread, "thread-planner");
                  assert.include(input.prompt, "Rename title to Fix login timeout");
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Revised plan ready.",
                    output: {
                      repo: "acme/app",
                      defaultBaseBranch: "main",
                      summary: "Revised plan for #42.",
                      nonPrItems: [],
                      prs: [
                        {
                          key: "P1",
                          title: "Fix login timeout",
                          summary: "Handle login timeout with retries.",
                          issues: ["https://github.com/acme/app/issues/42"],
                          trailer: "Closes #42",
                          touches: "src/auth.ts",
                          baseBranch: "main",
                          dependsOn: [],
                          effort: "high",
                          inScope: "Retry timeout cleanly",
                          outOfScope: "UI redesign",
                          settled: "",
                          verificationCommand: "pnpm test src/auth.test.ts",
                          notes: "",
                        },
                      ],
                    },
                  });
                  return { threadId: "thread-planner", turnId } satisfies AgentTurn;
                }

                if (input.origin.step === "implement-0") {
                  yield* Deferred.succeed(prRunIdDeferred, input.origin.runId);
                  assert.equal(input.routingRole, "implementer-high");
                  assert.deepStrictEqual(input.launch?.workspace, {
                    type: "worktree",
                    baseRef: "origin/main",
                    startFromOrigin: true,
                  });
                  assert.isTrue(
                    input.prompt.startsWith(
                      "Read [implement-playbook.md](/state/playbooks/abc/implement-playbook.md) and follow it.",
                    ),
                  );
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Need a retry policy decision.",
                    output: {
                      status: "question",
                      summary: "Need backoff choice.",
                      question: {
                        title: "Choose retry backoff",
                        context: "Login requests can use exponential or fixed backoff.",
                        recommendation: "Use exponential backoff",
                        choices: [
                          { value: "exponential", description: "Exponential backoff" },
                          { value: "fixed", description: "Fixed 1s delay" },
                        ],
                      },
                    },
                  });
                  return {
                    threadId: "thread-p1",
                    turnId,
                    model: {
                      providerInstanceId: "codex",
                      model: "gpt-5.4",
                      effort: "high",
                      routingRole: "implementer-high",
                      routingReason: "most_headroom",
                      headroom: { "codex:gpt-5.4": { left: 82, window: "5h" } },
                    },
                  } satisfies AgentTurn;
                }

                if (input.origin.step === "implement-1") {
                  assert.equal(input.thread, "thread-p1");
                  assert.include(input.prompt, "exponential");
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Opened draft PR.",
                    output: {
                      status: "opened",
                      prUrl,
                      headBranch: "wt/fix-login-timeout",
                      baseBranch: "main",
                      summary: "Implemented exponential retry backoff for login timeout.",
                      review: {
                        diff_lines: 42,
                        reviewer_count: 2,
                        mixed: true,
                        total_confirmed: 1,
                        blocking_applied: 1,
                        worth_fixing_applied: 0,
                        reviewers: [
                          {
                            lens: "correctness",
                            provider: "claudeAgent",
                            model: "claude-opus-4-7",
                            family: "claude",
                            effort: "high",
                            proposed: 1,
                            blocking: 1,
                            worth_fixing: 0,
                            rejected: 0,
                            nits: 0,
                            unique_confirmed: 1,
                          },
                        ],
                      },
                    },
                  });
                  return { threadId: "thread-p1", turnId } satisfies AgentTurn;
                }

                if (input.origin.step.startsWith("fix-")) {
                  assert.equal(input.thread, "thread-p1");
                  assert.include(input.prompt, "unit-tests");
                  prState.headSha = "sha-2";
                  prState.checks = [
                    {
                      name: "unit-tests",
                      status: "success",
                      description: "all passed",
                      url: "https://github.com/acme/app/actions/runs/2",
                    },
                  ];
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Fixed failing check.",
                    output: {
                      status: "updated",
                      summary: "Fixed flaky timeout assertion and pushed.",
                    },
                  });
                  return { threadId: "thread-p1", turnId } satisfies AgentTurn;
                }

                return { threadId: input.thread ?? "thread-unknown", turnId } satisfies AgentTurn;
              }),
            result: (turn, options) =>
              Effect.sync(() => {
                resultQuietMillis.set(
                  turn.turnId,
                  options?.quiet === undefined ? undefined : Duration.toMillis(options.quiet),
                );
                return (
                  turnOutputs.get(turn.turnId) ?? {
                    ending: "failed",
                    detail: `unexpected turn ${turn.turnId}`,
                    reply: "",
                  }
                );
              }),
            interrupt: () => Effect.succeed("stopped" as const),
          });

          const fakeForge = WorkflowForge.of({
            ...unavailable,
            issues: {
              ...unavailable.issues,
              list: () => Effect.succeed([]),
            },
            pullRequests: {
              ...unavailable.pullRequests,
              list: () => Effect.succeed([]),
              read: () =>
                Effect.sync(
                  () =>
                    ({
                      projectId: ProjectId.make("proj-1"),
                      host: "github.com",
                      repository: "acme/app",
                      number: 101,
                      title: "Fix login timeout",
                      url: prUrl,
                      state: prState.state,
                      isDraft: prState.isDraft,
                      headBranch: "wt/fix-login-timeout",
                      baseBranch: "main",
                      headSha: prState.headSha,
                      mergeability: prState.mergeability,
                      checks: structuredClone(prState.checks),
                    }) as unknown as PullRequestDetail,
                ).pipe(
                  Effect.tap((detail) =>
                    noteReference(
                      pullRequestReferenceOf(
                        {
                          projectId: ProjectId.make("proj-1"),
                          host: "github.com",
                          repository: "acme/app",
                          number: 101,
                        },
                        { url: detail.url, state: detail.state },
                      ),
                    ),
                  ),
                ),
              act: (_ref, action) =>
                Effect.sync(() => {
                  prActions.push(action);
                  if (action === "ready") {
                    prState.isDraft = false;
                    prState.state = "merged";
                  }
                }),
            },
          });

          const fakePlaybooks = Layer.succeed(
            PlaybookService.PlaybookService,
            PlaybookService.PlaybookService.of({
              prepare: ({ playbook }) =>
                Effect.sync(() => {
                  preparedPlaybooks.push(playbook);
                  return {
                    prompt:
                      "Read [implement-playbook.md](/state/playbooks/abc/implement-playbook.md) and follow it. ",
                  };
                }),
            }),
          );

          const fakePrOutcomes = Layer.succeed(
            PrOutcomes.PrOutcomes,
            PrOutcomes.PrOutcomes.of({
              record: (event) =>
                Effect.sync(() => {
                  recordedOutcomes.push(event);
                  return { ts: "2026-12-01T00:00:00.000Z" };
                }),
              readReport: () => Effect.die("readReport is not used in this test"),
            }),
          );

          const onRuntime = yield* WorkflowRuntime.make(
            Effect.succeed((definitions: ReadonlyArray<WorkflowDefinition>) =>
              WorkflowEngine.layer(definitions, storeLayer).pipe(
                Layer.provide(Layer.succeed(WorkflowAgents, fakeAgents)),
                Layer.provide(Layer.succeed(WorkflowForge, fakeForge)),
                Layer.provide(fakePlaybooks),
                Layer.provide(fakePrOutcomes),
                Layer.provide(database),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
            userDir,
            Effect.succeed(true),
            BUILT_IN_WORKFLOWS_DIR,
            { enabled: Effect.succeed(true), changes: Stream.empty },
          );

          yield* Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const definitions = yield* WorkflowRuntime.WorkflowDefinitions;

            const read = yield* definitions.read;
            assert.isNull(read.problem);
            assert.deepStrictEqual(
              read.files.flatMap((file) => file.problems),
              [],
            );
            const listed = read.files.flatMap((file) => file.workflows);
            assert.isTrue(listed.includes("coordinate@1"));
            assert.isTrue(listed.includes("coordinate-pr@1"));

            const { runId } = yield* workflows.start(
              "coordinate",
              { project: "proj-1", request: "Fix #42", concurrency: 2, maxFixRounds: 2 },
              { idempotencyKey: "coord-e2e-1" },
            );

            // Step 1: initial plan question -> request revision.
            const planQ0 = yield* waitForQuestion(
              workflows,
              runId,
              (q) => q.runId === runId && q.name === "approve-plan-0",
            );
            assert.equal(planQ0.kind, "plan");
            yield* workflows.answer(runId, "approve-plan-0", {
              choice: "revise",
              reason: "Rename title to Fix login timeout",
            });

            // Step 2: revised plan question -> approve.
            const planQ1 = yield* waitForQuestion(
              workflows,
              runId,
              (q) => q.runId === runId && q.name === "approve-plan-1",
            );
            assert.include(questionBodyOf(planQ1), "Fix login timeout");
            yield* workflows.answer(runId, "approve-plan-1", { choice: "approve" });

            // Step 3: child coordinate-pr starts, prepares Implement playbook, and relays a question.
            const prRunId = yield* Deferred.await(prRunIdDeferred);
            const relayedQuestion = yield* waitForQuestion(
              workflows,
              prRunId,
              (q) => q.runId === prRunId && q.name === "question-0",
            );
            const questionBody = questionBodyOf(relayedQuestion);
            assert.include(questionBody, "P1: Fix login timeout");
            assert.include(questionBody, "**What this unblocks:**");
            assert.include(questionBody, "Login requests can use exponential or fixed backoff.");
            assert.include(questionBody, "**Recommendation:** Use exponential backoff");
            assert.deepStrictEqual(preparedPlaybooks, ["implement"]);

            // Answer relayed question -> child opens draft PR, then waits on wait-checks-0.
            yield* workflows.answer(prRunId, "question-0", { choice: "exponential" });
            yield* waitForStepWaiting(workflows, prRunId, "wait-checks-0");
            // Ready must NEVER be called without explicit user approval.
            assert.deepStrictEqual(prActions, []);

            // Sweep failing checks -> triggers automatic fix round -> wait-checks-1 -> sweep passing checks -> pauses at ready gate.
            yield* workflows.sweep;
            yield* waitForStepWaiting(workflows, prRunId, "wait-checks-1");
            yield* workflows.sweep;
            const readyQuestion = yield* waitForQuestion(
              workflows,
              prRunId,
              (q) => q.runId === prRunId && q.kind === "ready",
            );
            assert.include(questionBodyOf(readyQuestion), "sha-2");
            assert.deepStrictEqual(prActions, []);
            // PR-thread agent turns pass a 45-minute quiet window so Implement playbook waits survive.
            assert.isTrue([...resultQuietMillis.values()].some((ms) => ms === 45 * 60 * 1000));

            // Approve marking ready -> calls pullRequests.act(..., "ready") -> transitions to merged -> sweep finishes run!
            yield* workflows.answer(prRunId, readyQuestion.name, { choice: "ready" });
            yield* waitForStepWaiting(workflows, prRunId, "wait-merge-1");
            assert.deepStrictEqual(prActions, ["ready"]);
            yield* workflows.sweep;
            const done = yield* workflows.waitFor(runId, (r) => r.status === "completed");
            assert.equal(done.status, "completed");

            // Verify recorded dispatch, review, and pr_outcome events.
            const dispatch = recordedOutcomes.find((e) => e.type === "dispatch");
            assert.isDefined(dispatch);
            assert.equal(
              dispatch!.type === "dispatch" && dispatch!.pr_key,
              `${runId.slice(0, 8)}:P1`,
            );
            assert.equal(dispatch!.type === "dispatch" && dispatch!.chosen_provider, "codex");
            assert.equal(dispatch!.type === "dispatch" && dispatch!.chosen_model, "gpt-5.4");
            assert.equal(dispatch!.type === "dispatch" && dispatch!.effort, "high");
            assert.equal(
              dispatch!.type === "dispatch" && dispatch!.routing_reason,
              "most_headroom",
            );
            assert.deepStrictEqual(dispatch!.type === "dispatch" ? dispatch!.headroom : undefined, {
              "codex:gpt-5.4": { left: 82, window: "5h" },
            });

            const review = recordedOutcomes.find((e) => e.type === "review");
            assert.isDefined(review);
            assert.equal(review!.type === "review" && review!.diff_lines, 42);
            assert.equal(review!.type === "review" && review!.reviewer_count, 2);
            assert.equal(review!.type === "review" && review!.total_confirmed, 1);

            const outcomeEvents = recordedOutcomes
              .filter((e) => e.type === "pr_outcome")
              .map((e) => e.event);
            assert.deepStrictEqual(outcomeEvents, ["opened", "fix_round", "merged"]);

            // Verify onEnd cleaned up coordinate/${runId}/ store entries.
            const leftover = yield* workflows.stored(`coordinate/${runId}/`);
            assert.deepStrictEqual(leftover, []);
          }).pipe(Effect.provide(Layer.succeedContext(onRuntime)));
        }),
    );

    it.effect(
      "stacks dependent PRs on forge-verified headBranch, forces non-draft PRs back to draft, retargets after parent merge, and handles dropped parents and missing headSha",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coord-stacked-" });
          const userDir = path.join(home, "workflows");
          yield* fs.makeDirectory(userDir);
          const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
          yield* Effect.provide(runWorkflowMigrations, database);

          const storeDeferred = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
          const storeLayer = Layer.effect(
            WorkflowStore.WorkflowStore,
            WorkflowStore.make.pipe(Effect.tap((store) => Deferred.succeed(storeDeferred, store))),
          );

          const waitForAnyQuestion = (
            workflows: Workflows.Workflows["Service"],
            predicate: (q: Workflows.WorkflowQuestion) => boolean,
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                const storeInstance = yield* Deferred.await(storeDeferred);
                const changes = yield* PubSub.subscribe(storeInstance.changes);
                while (true) {
                  const found = (yield* workflows.questions).find(predicate);
                  if (found !== undefined) return found;
                  yield* PubSub.take(changes);
                }
              }),
            );

          const waitForRunStep = (
            workflows: Workflows.Workflows["Service"],
            targetRunId: string,
            stepName: string,
          ) =>
            Effect.scoped(
              Effect.gen(function* () {
                const storeInstance = yield* Deferred.await(storeDeferred);
                const changes = yield* PubSub.subscribe(storeInstance.changes);
                while (true) {
                  const detail = yield* workflows.get(targetRunId);
                  if (
                    detail.run.status === "waiting" &&
                    detail.steps.some((s) => s.name === stepName && s.status === "running")
                  ) {
                    return;
                  }
                  if (
                    detail.run.status === "paused" ||
                    detail.run.status === "stopped" ||
                    detail.run.status === "completed" ||
                    detail.run.status === "cancelled"
                  ) {
                    return yield* Effect.die(
                      `Run ${targetRunId} ended as ${detail.run.status} waiting for ${stepName}: ${detail.run.detail ?? ""}`,
                    );
                  }
                  yield* Effect.repeat(PubSub.take(changes), {
                    until: (changed) => changed === targetRunId,
                  });
                }
              }),
            );

          type MockPr = {
            number: number;
            title: string;
            url: string;
            state: "open" | "closed" | "merged";
            isDraft: boolean;
            headBranch: string;
            baseBranch: string;
            headSha: string | undefined;
          };

          const p1Url = "https://github.com/acme/app/pull/201";
          const p2Url = "https://github.com/acme/app/pull/202";
          const p3Url = "https://github.com/acme/app/pull/203";
          const prs = new Map<string, MockPr>([
            [
              p1Url,
              {
                number: 201,
                title: "Base refactor",
                url: p1Url,
                state: "open",
                // Opened ready accidentally: workflow must force it back to draft before ready gate.
                isDraft: false,
                headBranch: "feat/base-refactor",
                baseBranch: "main",
                headSha: "aaa1111",
              },
            ],
            [
              p2Url,
              {
                number: 202,
                title: "Stacked feature",
                url: p2Url,
                state: "open",
                isDraft: true,
                headBranch: "feat/stacked-feature",
                baseBranch: "feat/base-refactor",
                headSha: "bbb2222",
              },
            ],
            [
              p3Url,
              {
                number: 203,
                title: "Rebased after drop",
                url: p3Url,
                state: "open",
                isDraft: true,
                headBranch: "feat/rebased",
                baseBranch: "main",
                headSha: undefined,
              },
            ],
          ]);

          const prActions: Array<{ readonly url: string; readonly action: string }> = [];
          const workspacesByTitle = new Map<string, unknown>();
          const retargetPrompts: Array<string> = [];
          const stackP1RunIdDeferred = yield* Deferred.make<string>();
          const stackP2RunIdDeferred = yield* Deferred.make<string>();
          let turnCounter = 0;
          const turnOutputs = new Map<string, AgentResult>();

          const fakeAgents = WorkflowAgents.of({
            start: (input) =>
              Effect.gen(function* () {
                turnCounter += 1;
                const turnId = `t-${turnCounter}`;
                if (input.origin.step === "plan-0") {
                  const isDroppedScenario = input.prompt.includes("SCENARIO_DROPPED");
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Plan ready.",
                    output: isDroppedScenario
                      ? {
                          repo: "acme/app",
                          defaultBaseBranch: "origin/main",
                          summary: "Dropped parent scenario",
                          nonPrItems: [],
                          prs: [
                            {
                              key: "P1",
                              title: "Will drop",
                              summary: "Stops",
                              issues: [],
                              trailer: "",
                              touches: "a.ts",
                              baseBranch: "",
                              dependsOn: [],
                              effort: "medium",
                              inScope: "",
                              outOfScope: "",
                              settled: "",
                              verificationCommand: "",
                              notes: "",
                            },
                            {
                              key: "P2",
                              title: "Depends on dropped",
                              summary: "Rebases onto main",
                              issues: [],
                              trailer: "",
                              touches: "b.ts",
                              baseBranch: "",
                              dependsOn: ["P1", "P1"],
                              effort: "medium",
                              inScope: "",
                              outOfScope: "",
                              settled: "",
                              verificationCommand: "",
                              notes: "",
                            },
                          ],
                        }
                      : {
                          repo: "acme/app",
                          defaultBaseBranch: "main",
                          summary: "Stacked run",
                          nonPrItems: [],
                          prs: [
                            {
                              key: "P1",
                              title: "Base refactor",
                              summary: "Base change",
                              issues: [],
                              trailer: "",
                              touches: "a.ts",
                              baseBranch: "main",
                              dependsOn: [],
                              effort: "high",
                              inScope: "",
                              outOfScope: "",
                              settled: "",
                              verificationCommand: "",
                              notes: "",
                            },
                            {
                              key: "P2",
                              title: "Stacked feature",
                              summary: "Builds on P1",
                              issues: [],
                              trailer: "",
                              touches: "b.ts",
                              baseBranch: "",
                              dependsOn: ["P1"],
                              effort: "high",
                              inScope: "",
                              outOfScope: "",
                              settled: "",
                              verificationCommand: "",
                              notes: "",
                            },
                          ],
                        },
                  });
                  return { threadId: `planner-${turnCounter}`, turnId } satisfies AgentTurn;
                }

                if (input.title.startsWith("P1: Base refactor")) {
                  yield* Deferred.succeed(stackP1RunIdDeferred, input.origin.runId);
                  workspacesByTitle.set(input.title, input.launch?.workspace);
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Opened P1",
                    output: {
                      status: "opened",
                      prUrl: p1Url,
                      // Intentionally wrong agent headBranch: workflow must publish forge's headBranch.
                      headBranch: "wrong-agent-branch",
                      baseBranch: "main",
                      summary: "Opened P1",
                    },
                  });
                  return { threadId: "thread-stack-p1", turnId } satisfies AgentTurn;
                }

                if (input.title.startsWith("P2: Stacked feature")) {
                  yield* Deferred.succeed(stackP2RunIdDeferred, input.origin.runId);
                  workspacesByTitle.set(input.title, input.launch?.workspace);
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Opened P2",
                    output: {
                      status: "opened",
                      prUrl: p2Url,
                      headBranch: "feat/stacked-feature",
                      baseBranch: "feat/base-refactor",
                      summary: "Opened P2",
                    },
                  });
                  return { threadId: "thread-stack-p2", turnId } satisfies AgentTurn;
                }

                if (input.origin.step.startsWith("retarget-")) {
                  retargetPrompts.push(input.prompt);
                  const p2 = prs.get(p2Url)!;
                  p2.baseBranch = "main";
                  p2.headSha = "bbb3333";
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Retargeted P2",
                    output: { status: "updated", summary: "Retargeted P2 to main" },
                  });
                  return { threadId: "thread-stack-p2", turnId } satisfies AgentTurn;
                }

                if (input.title.startsWith("P1: Will drop")) {
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Cannot do P1",
                    output: { status: "stopped", summary: "Out of scope" },
                  });
                  return { threadId: "thread-drop-p1", turnId } satisfies AgentTurn;
                }

                if (input.title.startsWith("P2: Depends on dropped")) {
                  workspacesByTitle.set(input.title, input.launch?.workspace);
                  turnOutputs.set(turnId, {
                    ending: "completed",
                    detail: "",
                    reply: "Opened P2 on main",
                    output: {
                      status: "opened",
                      prUrl: p3Url,
                      headBranch: "feat/rebased",
                      baseBranch: "main",
                      summary: "Opened P2",
                    },
                  });
                  return { threadId: "thread-drop-p2", turnId } satisfies AgentTurn;
                }

                return { threadId: input.thread ?? "thread-x", turnId } satisfies AgentTurn;
              }),
            result: (turn) =>
              Effect.sync(
                () =>
                  turnOutputs.get(turn.turnId) ?? {
                    ending: "failed",
                    detail: `unexpected ${turn.turnId}`,
                    reply: "",
                  },
              ),
            interrupt: () => Effect.succeed("stopped" as const),
          });

          const fakeForge = WorkflowForge.of({
            ...unavailable,
            issues: { ...unavailable.issues, list: () => Effect.succeed([]) },
            pullRequests: {
              ...unavailable.pullRequests,
              list: () => Effect.succeed([]),
              read: (ref) =>
                Effect.sync(() => {
                  const key = "url" in ref ? ref.url : "";
                  const pr = prs.get(key);
                  if (pr === undefined) throw new Error(`PR not found: ${key}`);
                  return {
                    projectId: ProjectId.make("proj-1"),
                    host: "github.com",
                    repository: "acme/app",
                    number: pr.number,
                    title: pr.title,
                    url: pr.url,
                    state: pr.state,
                    isDraft: pr.isDraft,
                    headBranch: pr.headBranch,
                    baseBranch: pr.baseBranch,
                    headSha: pr.headSha,
                    mergeability: "mergeable",
                    checks: [{ name: "ci", status: "success", description: null, url: null }],
                  } as unknown as PullRequestDetail;
                }).pipe(
                  Effect.tap((detail) =>
                    noteReference(
                      pullRequestReferenceOf(
                        {
                          projectId: ProjectId.make("proj-1"),
                          host: "github.com",
                          repository: "acme/app",
                          number: detail.number,
                        },
                        { url: detail.url, state: detail.state },
                      ),
                    ),
                  ),
                ),
              act: (ref, action) =>
                Effect.sync(() => {
                  const key = "url" in ref ? ref.url : "";
                  prActions.push({ url: key, action });
                  const pr = prs.get(key);
                  if (!pr) return;
                  if (action === "draft") pr.isDraft = true;
                  if (action === "ready") {
                    pr.isDraft = false;
                    pr.state = "merged";
                  }
                }),
            },
          });

          const runtime = yield* WorkflowRuntime.make(
            Effect.succeed((definitions: ReadonlyArray<WorkflowDefinition>) =>
              WorkflowEngine.layer(definitions, storeLayer).pipe(
                Layer.provide(Layer.succeed(WorkflowAgents, fakeAgents)),
                Layer.provide(Layer.succeed(WorkflowForge, fakeForge)),
                Layer.provide(
                  Layer.succeed(
                    PlaybookService.PlaybookService,
                    PlaybookService.PlaybookService.of({
                      prepare: () => Effect.succeed({ prompt: "Follow implement playbook." }),
                    }),
                  ),
                ),
                Layer.provide(
                  Layer.succeed(
                    PrOutcomes.PrOutcomes,
                    PrOutcomes.PrOutcomes.of({
                      record: () => Effect.succeed({ ts: "2026-12-01T00:00:00.000Z" }),
                      readReport: () => Effect.die("unused"),
                    }),
                  ),
                ),
                Layer.provide(database),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
            userDir,
            Effect.succeed(true),
            BUILT_IN_WORKFLOWS_DIR,
            { enabled: Effect.succeed(true), changes: Stream.empty },
          );

          yield* Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;

            // Scenario 1: Stacked PRs (P1 -> P2) + force-draft + retarget on P1 merge.
            const { runId: stackRunId } = yield* workflows.start(
              "coordinate",
              { project: "proj-1", request: "SCENARIO_STACKED", concurrency: 2, maxFixRounds: 1 },
              { idempotencyKey: "coord-stack-1" },
            );
            const planQ = yield* waitForAnyQuestion(
              workflows,
              (q) => q.runId === stackRunId && q.name === "approve-plan-0",
            );
            yield* workflows.answer(stackRunId, planQ.name, { choice: "approve" });

            // Wait until P2 has started (proves P1 verified & published forge headBranch and P2 stacked on it).
            const p1RunId = yield* Deferred.await(stackP1RunIdDeferred);
            const p2RunId = yield* Deferred.await(stackP2RunIdDeferred);
            yield* waitForRunStep(workflows, p1RunId, "wait-checks-0");
            yield* waitForRunStep(workflows, p2RunId, "wait-checks-0");

            // P1 opened non-draft -> forced back to draft; P2 stacked on forge's feat/base-refactor (not wrong-agent-branch).
            assert.deepStrictEqual(prActions, [{ url: p1Url, action: "draft" }]);
            assert.deepStrictEqual(workspacesByTitle.get("P2: Stacked feature"), {
              type: "worktree",
              baseRef: "origin/feat/base-refactor",
              startFromOrigin: true,
            });

            // Sweep checks -> both reach ready gate; approve P1 first so P1 merges, then sweep P2 so P2 retargets.
            yield* workflows.sweep;
            const p1Ready = yield* waitForAnyQuestion(
              workflows,
              (q) => q.runId === p1RunId && q.kind === "ready",
            );
            yield* workflows.answer(p1RunId, p1Ready.name, { choice: "ready" });
            yield* waitForRunStep(workflows, p1RunId, "wait-merge-0");
            yield* workflows.sweep;
            yield* workflows.waitFor(p1RunId, (r) => r.status === "completed");

            // Now answer P2's initial ready prompt with keep-draft, sweep wait-merge-0 -> next round sees P1 merged and retargets P2 to main!
            const p2Ready0 = yield* waitForAnyQuestion(
              workflows,
              (q) => q.runId === p2RunId && q.kind === "ready",
            );
            yield* workflows.answer(p2RunId, p2Ready0.name, { choice: "keep-draft" });
            yield* waitForRunStep(workflows, p2RunId, "wait-merge-0");
            // Simulate P2 moving forward so wait-merge-0/wait-checks-1 wakes on sweep after P1 merged.
            prs.get(p2Url)!.headSha = "bbb2223";
            yield* workflows.signal(
              { runId: p2RunId, wait: "wait-merge-0" },
              { state: "open", checks: "passing", mergeability: "mergeable", url: p2Url },
              { id: "sig-p2-wake" },
            );
            yield* waitForRunStep(workflows, p2RunId, "wait-checks-1");
            yield* workflows.sweep;
            yield* waitForRunStep(workflows, p2RunId, "wait-checks-2");
            assert.equal(retargetPrompts.length, 1);
            assert.include(retargetPrompts[0]!, "retarget its base branch to main");
            yield* workflows.sweep;

            const p2Ready2 = yield* waitForAnyQuestion(
              workflows,
              (q) => q.runId === p2RunId && q.kind === "ready",
            );
            yield* workflows.answer(p2RunId, p2Ready2.name, { choice: "ready" });
            yield* waitForRunStep(workflows, p2RunId, "wait-merge-2");
            yield* workflows.sweep;
            const stackDone = yield* workflows.waitFor(stackRunId, (r) => r.status === "completed");
            assert.equal(stackDone.status, "completed");

            // Scenario 2: Dropped parent escalation + duplicate dependsOn normalization + missing headSha keep-draft stability.
            const { runId: dropRunId } = yield* workflows.start(
              "coordinate",
              { project: "proj-1", request: "SCENARIO_DROPPED", concurrency: 2, maxFixRounds: 1 },
              { idempotencyKey: "coord-drop-1" },
            );
            const dropPlanQ = yield* waitForAnyQuestion(
              workflows,
              (q) => q.runId === dropRunId && q.name === "approve-plan-0",
            );
            yield* workflows.answer(dropRunId, dropPlanQ.name, { choice: "approve" });

            const p1Stopped = yield* waitForAnyQuestion(
              workflows,
              (q) => q.name === "impl-stopped-0",
            );
            yield* workflows.answer(p1Stopped.runId, p1Stopped.name, { choice: "drop" });

            const depDroppedQ = yield* waitForAnyQuestion(
              workflows,
              (q) => q.name === "dep-dropped-P1",
            );
            yield* workflows.answer(depDroppedQ.runId, depDroppedQ.name, { choice: "rebase" });

            const dropP2RunId = depDroppedQ.runId;
            yield* waitForRunStep(workflows, dropP2RunId, "wait-checks-0");
            assert.deepStrictEqual(workspacesByTitle.get("P2: Depends on dropped"), {
              type: "worktree",
              baseRef: "origin/main",
              startFromOrigin: true,
            });
            yield* workflows.sweep;
            const p3Ready = yield* waitForAnyQuestion(
              workflows,
              (q) => q.runId === dropP2RunId && q.kind === "ready",
            );
            // User picks keep-draft when headSha is undefined -> waking wait-merge-0 must NOT ask ready again!
            yield* workflows.answer(dropP2RunId, p3Ready.name, { choice: "keep-draft" });
            yield* waitForRunStep(workflows, dropP2RunId, "wait-merge-0");
            yield* workflows.signal(
              { runId: dropP2RunId, wait: "wait-merge-0" },
              { state: "open", checks: "passing", mergeability: "mergeable", url: p3Url },
              { id: "sig-p3-wake" },
            );
            yield* waitForRunStep(workflows, dropP2RunId, "wait-checks-1");
            yield* workflows.sweep;
            yield* waitForRunStep(workflows, dropP2RunId, "wait-merge-1");

            // Merging externally finishes the run.
            prs.get(p3Url)!.state = "merged";
            yield* workflows.sweep;
            const dropDone = yield* workflows.waitFor(dropRunId, (r) => r.status === "completed");
            assert.equal(dropDone.status, "completed");
          }).pipe(Effect.provide(Layer.succeedContext(runtime)));
        }),
    );
  },
);
