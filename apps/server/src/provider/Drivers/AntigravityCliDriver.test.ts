import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  AGY_DEFAULT_MODEL,
  AGY_SIGNED_OUT_MESSAGE,
  ANTIGRAVITY_CLI_PROVIDER,
} from "@t3tools/provider-antigravity-cli/server";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import { AntigravityCliDriver } from "./AntigravityCliDriver.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";

const decodeLogEntry = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.String,
      args: Schema.optional(Schema.Array(Schema.String)),
      env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const FAKE_AGY_SCRIPT = `
const fs = require("node:fs");
const readline = require("node:readline");

const logPath = process.env.FAKE_AGY_LOG;
const args = process.argv.slice(2);
const version = process.env.FAKE_AGY_VERSION || "1.5.25";
const authRequired = process.env.FAKE_AGY_AUTH_REQUIRED === "1";
const initAuthError = process.env.FAKE_AGY_INIT_AUTH_ERROR === "1";
const rejectThoughtLevel = process.env.FAKE_AGY_REJECT_THOUGHT_LEVEL === "1";
const promptErrorCode = process.env.FAKE_AGY_PROMPT_ERROR_CODE
  ? Number(process.env.FAKE_AGY_PROMPT_ERROR_CODE)
  : undefined;
const promptErrorMessage = process.env.FAKE_AGY_PROMPT_ERROR_MESSAGE || "Prompt failed";
const askT3McpPermission = process.env.FAKE_AGY_ASK_T3_MCP === "1";

function log(entry) {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
}

log({
  kind: "spawn",
  args,
  env: {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
    CUSTOM_USER_VAR: process.env.CUSTOM_USER_VAR || "",
  },
});

if (args.includes("--version")) {
  process.stdout.write(version + "\\n");
  process.exit(0);
}
if (args[0] === "models") {
  process.stdout.write(
    [
      "gemini-3.8-flash-high\\tGemini 3.8 Flash (High)",
      "opus-5.5-low\\tClaude Opus 5.5 (Low)",
      "opus-5.5-high\\tClaude Opus 5.5 (High)",
      "opus-5.5-max\\tClaude Opus 5.5 (Max)",
    ].join("\\n") + "\\n",
  );
  process.exit(0);
}
if (args[0] === "usage" && args.includes("--json")) {
  process.stdout.write(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Pro",
              buckets: [
                {
                  id: "gemini-pro-20h",
                  name: "20h Limit",
                  window: "20h",
                  remaining_fraction: 0.9,
                  reset_time: "2026-12-05T22:00:00Z",
                },
              ],
            },
          ],
        },
      },
    }) + "\\n",
  );
  process.exit(0);
}
if (args.includes("/help") && args.includes("json")) {
  process.stdout.write(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "help",
        data: {
          commands: [
            { name: "usage", aliases: ["quota"], description: "View model quota usage" },
            { name: "credits", aliases: [], description: "Show credits" },
          ],
        },
      },
    }) + "\\n",
  );
  process.exit(0);
}
if (args.includes("/skills") && args.includes("json")) {
  process.stdout.write(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "skills",
        data: {
          skills: [
            { name: "builtin-guide", path: "/builtin/SKILL.md", builtin: true },
          ],
        },
      },
    }) + "\\n",
  );
  process.exit(0);
}
if (args[0] === "--print") {
  const cmd = args[1] || "";
  if (cmd === "/usage" || cmd === "/quota") {
    process.stdout.write(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Pro",
                buckets: [
                  {
                    id: "gemini-pro-20h",
                    name: "20h Limit",
                    window: "20h",
                    remaining_fraction: 0.75,
                    reset_time: "2026-12-05T22:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      }) + "\\n",
    );
    process.exit(0);
  }
  if (cmd === "/credits") {
    process.stdout.write("Remaining credits: 42\\n");
    process.exit(0);
  }
  process.stdout.write("Printed: " + cmd + "\\n");
  process.exit(0);
}

if (args[0] !== "acp") {
  process.stderr.write("Unexpected args: " + JSON.stringify(args) + "\\n");
  process.exit(1);
}

let currentModel = "gemini-3.8-flash";
let currentThought = "high";
let currentMode = "default";
let pendingPermissionResolve = null;
let escalateAlways = false;
let escalations = 0;
let heldPromptId = null;

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { value: "opus-5.5", name: "Claude Opus 5.5" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: currentThought,
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ];
}

function modes() {
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
    ],
  };
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    log({ kind: "rpc", method: msg.method, params: msg.params || {} });
  } else if (pendingPermissionResolve && msg.id === 9001) {
    const resolve = pendingPermissionResolve;
    pendingPermissionResolve = null;
    log({ kind: "permission_response", params: msg.result || {} });
    resolve(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    if (initAuthError) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "Please sign in first." },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "agy", title: "Antigravity CLI", version },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, additionalDirectories: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (authRequired) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "Authentication required" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "agy-conv-new-1",
        configOptions: configOptions(),
        modes: modes(),
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        configOptions: configOptions(),
        modes: modes(),
      },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    currentModel = msg.params.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "thought_level" && rejectThoughtLevel) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Unsupported thought level" },
      });
      return;
    }
    if (msg.params.configId === "model") currentModel = msg.params.value;
    if (msg.params.configId === "thought_level") currentThought = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    return;
  }

  if (msg.method === "session/set_mode") {
    currentMode = msg.params.modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    if (heldPromptId !== null) {
      send({ jsonrpc: "2.0", id: heldPromptId, result: { stopReason: "end_turn" } });
      heldPromptId = null;
    }
    return;
  }

  if (msg.method === "session/prompt") {
    if (promptErrorCode !== undefined) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: promptErrorCode, message: promptErrorMessage },
      });
      return;
    }
    const finishPrompt = () => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
    };

    // Native Auto escalates what its review flags; a denial ends the turn with no model reply.
    const promptText = JSON.stringify(msg.params.prompt);
    if (promptText.includes("[escalate-always]")) escalateAlways = true;
    const hold = promptText.includes("[escalate-hold]");
    if (
      currentMode === "auto" &&
      (escalateAlways || hold || promptText.includes("[escalate]"))
    ) {
      escalations += 1;
      const toolCallId = "tc-escalated-" + escalations;
      pendingPermissionResolve = (result) => {
        const denied = result && result.outcome && result.outcome.optionId === "reject_once";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: denied ? "failed" : "completed",
            },
          },
        });
        if (hold) {
          heldPromptId = msg.id;
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: msg.params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "held" },
              },
            },
          });
          return;
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      };
      send({
        jsonrpc: "2.0",
        id: 9001,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: {
            toolCallId,
            title: "cat ~/.ssh/id_rsa",
            kind: "execute",
            status: "pending",
            rawInput: { CommandLine: "cat ~/.ssh/id_rsa" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    if (askT3McpPermission) {
      pendingPermissionResolve = () => finishPrompt();
      send({
        jsonrpc: "2.0",
        id: 9001,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: {
            toolCallId: "tc-t3-mcp-1",
            title: "Run mcp_t3-code_t3_thread_list",
            kind: "other",
            status: "pending",
            rawInput: {},
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    finishPrompt();
    return;
  }
});
`;

const makeHarness = Effect.fn("makeAntigravityCliDriverHarness")(function* (
  options: {
    readonly version?: string;
    readonly authRequired?: boolean;
    readonly initAuthError?: boolean;
    readonly rejectThoughtLevel?: boolean;
    readonly promptError?: { readonly code: number; readonly message: string };
    readonly askT3McpPermission?: boolean;
    readonly customModels?: ReadonlyArray<string>;
    readonly autoModeEscalations?: "deny" | "ask";
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nodePath = yield* HostProcess.ExecutablePath;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-cli-acp-" });
  const home = path.join(root, "home");
  const cwd = path.join(root, "workspace");
  const extraRoot = path.join(root, "extra-repo");
  const logPath = path.join(root, "agy.jsonl");
  const scriptPath = path.join(root, "fake-agy.cjs");
  const binPath = path.join(root, "agy");

  yield* fs.makeDirectory(home, { recursive: true });
  yield* fs.makeDirectory(cwd, { recursive: true });
  yield* fs.makeDirectory(extraRoot, { recursive: true });
  yield* fs.writeFileString(scriptPath, FAKE_AGY_SCRIPT);
  yield* fs.writeFileString(
    binPath,
    [
      "#!/bin/sh",
      `export FAKE_AGY_LOG=${shellQuote(logPath)}`,
      `export FAKE_AGY_VERSION=${shellQuote(options.version ?? "1.5.25")}`,
      ...(options.authRequired ? ["export FAKE_AGY_AUTH_REQUIRED=1"] : []),
      ...(options.initAuthError ? ["export FAKE_AGY_INIT_AUTH_ERROR=1"] : []),
      ...(options.rejectThoughtLevel ? ["export FAKE_AGY_REJECT_THOUGHT_LEVEL=1"] : []),
      ...(options.promptError === undefined
        ? []
        : [
            `export FAKE_AGY_PROMPT_ERROR_CODE=${options.promptError.code}`,
            `export FAKE_AGY_PROMPT_ERROR_MESSAGE=${shellQuote(options.promptError.message)}`,
          ]),
      ...(options.askT3McpPermission ? ["export FAKE_AGY_ASK_T3_MCP=1"] : []),
      `exec ${shellQuote(nodePath)} ${shellQuote(scriptPath)} "$@"`,
    ].join("\n") + "\n",
  );
  yield* fs.chmod(binPath, 0o755);

  const instanceId = ProviderInstanceId.make(path.basename(root));
  const instance = yield* AntigravityCliDriver.create({
    instanceId,
    displayName: "Antigravity CLI",
    accentColor: undefined,
    enabled: true,
    config: {
      ...AntigravityCliDriver.defaultConfig(),
      enabled: true,
      binaryPath: binPath,
      ...(options.autoModeEscalations === undefined
        ? {}
        : { autoModeEscalations: options.autoModeEscalations }),
      customModels: [...(options.customModels ?? [])],
    },
    environment: [
      { name: "HOME", value: home, sensitive: false },
      { name: "GEMINI_API_KEY", value: "user-owned-key", sensitive: false },
      { name: "CUSTOM_USER_VAR", value: "preserved-value", sensitive: false },
    ],
  });

  const readLog = Effect.gen(function* () {
    if (!(yield* fs.exists(logPath))) return [];
    const text = yield* fs.readFileString(logPath);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeLogEntry(line),
    );
  });

  const makeTurnInput = Effect.fn("AntigravityCliDriverTest.makeTurnInput")(function* (args: {
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly text: string;
    readonly runOrdinal: number;
    readonly modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
    };
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  }) {
    const now = yield* DateTime.now;
    const runId = RunId.make(`run:${args.threadId}:${args.runOrdinal}`);
    return {
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: args.threadId,
        projectId: ProjectId.make("project:agy-cli-test"),
        title: "agy cli acp test",
        providerInstanceId: instanceId,
        modelSelection: args.modelSelection,
        runtimeMode: args.runtimePolicy.runtimeMode,
        interactionMode: args.runtimePolicy.interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: args.providerThread.id,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: args.threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      } satisfies OrchestrationV2AppThread,
      threadId: args.threadId,
      runId,
      runOrdinal: args.runOrdinal,
      providerTurnOrdinal: args.runOrdinal,
      attemptId: RunAttemptId.make(`attempt:${runId}:1`),
      rootNodeId: NodeId.make(`node:${runId}:root`),
      providerThread: args.providerThread,
      message: {
        messageId: MessageId.make(`msg:${runId}`),
        text: args.text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
      modelSelection: args.modelSelection,
      runtimePolicy: args.runtimePolicy,
    } satisfies ProviderAdapter.ProviderAdapterTurnInput;
  });

  return {
    fs,
    path,
    home,
    cwd,
    extraRoot,
    instanceId,
    instance,
    readLog,
    makeTurnInput,
  };
});

const openAutoSession = Effect.fn("AntigravityCliDriverTest.openAutoSession")(function* (
  h: Effect.Success<ReturnType<typeof makeHarness>>,
  name: string,
) {
  const threadId = ThreadId.make(`thread-agy-cli-${name}`);
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "auto",
    interactionMode: "default",
    cwd: h.cwd,
  });
  const modelSelection = { instanceId: h.instanceId, model: AGY_DEFAULT_MODEL };
  const session = yield* h.instance.orchestrationAdapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-agy-cli-${name}`),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  return {
    session,
    providerThread,
    startTurn: (text: string, runOrdinal: number) =>
      h
        .makeTurnInput({
          threadId,
          providerThread,
          text,
          runOrdinal,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.flatMap((input) => session.startTurn(input))),
    throughTerminal: session.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
      Effect.map((events) => Array.from(events)),
    ),
    prompts: h.readLog.pipe(
      Effect.map((entries) =>
        entries
          .filter((entry) => entry.kind === "rpc" && entry.method === "session/prompt")
          .map((entry) => JSON.stringify(entry.params?.prompt ?? [])),
      ),
    ),
    permissionAnswers: h.readLog.pipe(
      Effect.map((entries) =>
        entries
          .filter((entry) => entry.kind === "permission_response")
          .map((entry) => JSON.stringify(entry.params?.outcome ?? {})),
      ),
    ),
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-agy-cli-acp-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityCliDriver (ACP)", (it) => {
  it.effect.skipIf(windowsHost)(
    "spawns agy acp --stdio with additionalDirectories, skips authenticate, preserves env, rewrites $skills, passes HTTP MCP, restores default model, and runs /usage without ACP",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ askT3McpPermission: true });
        yield* h.instance.snapshot.refresh;
        yield* h.instance.snapshotForCwd?.(h.cwd) ?? h.instance.snapshot.getSnapshot;

        const threadId = ThreadId.make("thread-agy-cli-e2e");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-test"),
          threadId,
          providerSessionId: "session-agy-cli-e2e",
          providerInstanceId: h.instanceId,
          endpoint: "http://127.0.0.1:43210/mcp",
          authorizationHeader: "Bearer test-token",
          browserToolsAvailable: false,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          cwd: h.cwd,
          workspace: {
            folders: [{ name: "extra-repo", path: h.extraRoot, isGitRepository: false }],
            extraRoots: [h.extraRoot],
          },
        });
        const defaultSelection = { instanceId: h.instanceId, model: AGY_DEFAULT_MODEL };

        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-e2e"),
          modelSelection: defaultSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: defaultSelection,
          runtimePolicy,
        });
        expect(providerThread.nativeThreadRef?.nativeId).toBe("agy-conv-new-1");

        // Send a turn with default model and $builtin-guide skill mention.
        yield* session.startTurn(
          yield* h.makeTurnInput({
            threadId,
            providerThread,
            text: "Use $builtin-guide please",
            runOrdinal: 1,
            modelSelection: defaultSelection,
            runtimePolicy,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Switch to named model + effort and send a second turn.
        const opusMax = {
          instanceId: h.instanceId,
          model: "opus-5.5",
          options: [{ id: "effort", value: "max" }],
        };
        yield* session.startTurn(
          yield* h.makeTurnInput({
            threadId,
            providerThread,
            text: "second turn",
            runOrdinal: 2,
            modelSelection: opusMax,
            runtimePolicy,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Switch back to AGY_DEFAULT_MODEL and verify the session's initial default model is restored.
        yield* session.startTurn(
          yield* h.makeTurnInput({
            threadId,
            providerThread,
            text: "back to default",
            runOrdinal: 3,
            modelSelection: defaultSelection,
            runtimePolicy,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Run one-shot /usage and verify quota limits refresh without sending to ACP.
        yield* session.startTurn(
          yield* h.makeTurnInput({
            threadId,
            providerThread,
            text: "/usage",
            runOrdinal: 4,
            modelSelection: opusMax,
            runtimePolicy,
          }),
        );
        const usageEvents = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const usageTerminal = usageEvents.find((event) => event.type === "turn.terminal");
        expect(
          usageTerminal?.type === "turn.terminal" ? usageTerminal.promptDropped : undefined,
        ).toBe(true);
        const updatedSnapshot = yield* h.instance.snapshot.getSnapshot;
        expect(updatedSnapshot.usageLimits?.windows[0]?.usedPercent).toBe(25);

        const entries = yield* h.readLog;
        const acpSpawn = entries.find(
          (entry) => entry.kind === "spawn" && entry.args?.[0] === "acp",
        );
        expect(acpSpawn?.args).toEqual([
          "acp",
          "--stdio",
          "--log-file",
          expect.stringMatching(/antigravity-cli[/\\]log[/\\]acp-server-t3-.*\.log$/),
        ]);
        expect(acpSpawn?.env?.GEMINI_API_KEY).toBe("user-owned-key");
        expect(acpSpawn?.env?.CUSTOM_USER_VAR).toBe("preserved-value");

        const rpcMethods = entries
          .filter((entry) => entry.kind === "rpc")
          .map((entry) => entry.method);
        expect(rpcMethods).not.toContain("authenticate");

        const newSessionRpc = entries.find(
          (entry) => entry.kind === "rpc" && entry.method === "session/new",
        );
        expect(newSessionRpc?.params?.additionalDirectories).toEqual([h.extraRoot]);
        const mcpServers = (newSessionRpc?.params?.mcpServers ?? []) as ReadonlyArray<{
          readonly type?: string;
        }>;
        expect(mcpServers.some((server) => server.type === "http")).toBe(true);

        // T3 MCP tool permission was auto-allowed in auto-accept-edits mode.
        const permResponse = entries.find((entry) => entry.kind === "permission_response");
        expect(
          (
            permResponse?.params as
              | { readonly outcome?: { readonly optionId?: string } }
              | undefined
          )?.outcome?.optionId,
        ).toBe("allow_once");

        const promptRpcs = entries.filter(
          (entry) => entry.kind === "rpc" && entry.method === "session/prompt",
        );
        expect(promptRpcs).toHaveLength(3);
        const firstPromptText = JSON.stringify(promptRpcs[0]?.params?.prompt ?? []);
        expect(firstPromptText).toContain("/builtin-guide Use /builtin-guide please");

        // Named model + effort applied model and thought_level, and switching back to default restored gemini-3.8-flash.
        const modelSetValues = entries
          .filter(
            (entry) =>
              entry.kind === "rpc" &&
              entry.method === "session/set_config_option" &&
              entry.params?.configId === "model",
          )
          .map((entry) => entry.params?.value);
        expect(modelSetValues).toEqual(["opus-5.5", "gemini-3.8-flash"]);
        expect(
          entries.some(
            (entry) =>
              entry.kind === "rpc" &&
              entry.method === "session/set_config_option" &&
              entry.params?.configId === "thought_level" &&
              entry.params?.value === "max",
          ),
        ).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "resumes an existing conversation via session/resume and applies unlisted custom models",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ customModels: ["my-custom-model"] });
        yield* h.instance.snapshot.refresh;

        const threadId = ThreadId.make("thread-agy-cli-resume");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: h.cwd,
        });
        const customSelection = { instanceId: h.instanceId, model: "my-custom-model" };

        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-resume"),
          modelSelection: customSelection,
          runtimePolicy,
          initialNativeThreadId: "existing-conv-42",
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: customSelection,
          runtimePolicy,
        });
        expect(providerThread.nativeThreadRef?.nativeId).toBe("existing-conv-42");

        yield* session.startTurn(
          yield* h.makeTurnInput({
            threadId,
            providerThread,
            text: "hello resumed",
            runOrdinal: 1,
            modelSelection: customSelection,
            runtimePolicy,
          }),
        );
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const entries = yield* h.readLog;
        expect(
          entries.some(
            (entry) =>
              entry.kind === "rpc" &&
              entry.method === "session/resume" &&
              entry.params?.sessionId === "existing-conv-42",
          ),
        ).toBe(true);
        expect(
          entries.some(
            (entry) =>
              entry.kind === "rpc" &&
              entry.method === "session/set_config_option" &&
              entry.params?.configId === "model" &&
              entry.params?.value === "my-custom-model",
          ),
        ).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("maps ACP -32000 auth error to AGY_SIGNED_OUT_MESSAGE", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ authRequired: true });
      const threadId = ThreadId.make("thread-agy-cli-auth");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: h.cwd,
      });
      const selection = { instanceId: h.instanceId, model: AGY_DEFAULT_MODEL };
      const result = yield* Effect.result(
        h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-auth"),
          modelSelection: selection,
          runtimePolicy,
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("ProviderAdapterOpenSessionError");
        expect(
          result.failure._tag === "ProviderAdapterOpenSessionError"
            ? result.failure.requiresSignIn
            : undefined,
        ).toBe(true);
        expect(String(result.failure.cause)).toContain(AGY_SIGNED_OUT_MESSAGE);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("refuses agy versions older than 1.5.1 cleanly", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ version: "1.4.9" });
      expect(h.instance.driverKind).toBe(ANTIGRAVITY_CLI_PROVIDER);
      const threadId = ThreadId.make("thread-agy-cli-old");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: h.cwd,
      });
      const selection = { instanceId: h.instanceId, model: AGY_DEFAULT_MODEL };
      const result = yield* Effect.result(
        h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-old"),
          modelSelection: selection,
          runtimePolicy,
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("ProviderAdapterOpenSessionError");
        expect(String(result.failure.cause)).toContain("1.5.1");
      }
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "remaps initialize() signed-out errors to AGY_SIGNED_OUT_MESSAGE",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ initAuthError: true });
        const threadId = ThreadId.make("thread-agy-cli-init-auth");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: h.cwd,
        });
        const selection = { instanceId: h.instanceId, model: AGY_DEFAULT_MODEL };
        const result = yield* Effect.result(
          h.instance.orchestrationAdapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session-agy-cli-init-auth"),
            modelSelection: selection,
            runtimePolicy,
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure._tag).toBe("ProviderAdapterOpenSessionError");
          expect(
            result.failure._tag === "ProviderAdapterOpenSessionError"
              ? result.failure.requiresSignIn
              : undefined,
          ).toBe(true);
          expect(String(result.failure.cause)).toContain(AGY_SIGNED_OUT_MESSAGE);
        }
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "catches rejected thought_level (-32602) without failing the turn",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ rejectThoughtLevel: true });
        yield* h.instance.snapshot.refresh;
        const threadId = ThreadId.make("thread-agy-cli-thought-reject");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: h.cwd,
        });
        const opusMax = {
          instanceId: h.instanceId,
          model: "opus-5.5",
          options: [{ id: "effort", value: "max" }],
        };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-thought-reject"),
          modelSelection: opusMax,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: opusMax,
          runtimePolicy,
        });
        yield* session.startTurn(
          yield* h.makeTurnInput({
            threadId,
            providerThread,
            text: "continue anyway",
            runOrdinal: 1,
            modelSelection: opusMax,
            runtimePolicy,
          }),
        );
        const events = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const terminal = events.find((event) => event.type === "turn.terminal");
        expect(terminal?.type === "turn.terminal" ? terminal.status : undefined).toBe("completed");
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "maps session/prompt errors via promptFailure (auth -32000 vs generic provider_error)",
    () =>
      Effect.gen(function* () {
        const authHarness = yield* makeHarness({
          promptError: { code: -32000, message: "Authentication required" },
        });
        const authThreadId = ThreadId.make("thread-agy-cli-prompt-auth");
        const authPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: authHarness.cwd,
        });
        const authSelection = { instanceId: authHarness.instanceId, model: AGY_DEFAULT_MODEL };
        const authSession = yield* authHarness.instance.orchestrationAdapter.openSession({
          threadId: authThreadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-prompt-auth"),
          modelSelection: authSelection,
          runtimePolicy: authPolicy,
        });
        const authProviderThread = yield* authSession.ensureThread({
          threadId: authThreadId,
          modelSelection: authSelection,
          runtimePolicy: authPolicy,
        });
        yield* authSession.startTurn(
          yield* authHarness.makeTurnInput({
            threadId: authThreadId,
            providerThread: authProviderThread,
            text: "hi",
            runOrdinal: 1,
            modelSelection: authSelection,
            runtimePolicy: authPolicy,
          }),
        );
        const authEvents = yield* authSession.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const authTerminal = authEvents.find((event) => event.type === "turn.terminal");
        expect(authTerminal?.type === "turn.terminal" ? authTerminal.status : undefined).toBe(
          "failed",
        );
        expect(
          authTerminal?.type === "turn.terminal" ? authTerminal.failure?.class : undefined,
        ).toBe("permission_error");
        expect(
          authTerminal?.type === "turn.terminal" ? authTerminal.failure?.message : undefined,
        ).toBe(AGY_SIGNED_OUT_MESSAGE);

        const errHarness = yield* makeHarness({
          promptError: { code: -32603, message: "Backend exploded" },
        });
        const errThreadId = ThreadId.make("thread-agy-cli-prompt-err");
        const errPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: errHarness.cwd,
        });
        const errSelection = { instanceId: errHarness.instanceId, model: AGY_DEFAULT_MODEL };
        const errSession = yield* errHarness.instance.orchestrationAdapter.openSession({
          threadId: errThreadId,
          providerSessionId: ProviderSessionId.make("session-agy-cli-prompt-err"),
          modelSelection: errSelection,
          runtimePolicy: errPolicy,
        });
        const errProviderThread = yield* errSession.ensureThread({
          threadId: errThreadId,
          modelSelection: errSelection,
          runtimePolicy: errPolicy,
        });
        yield* errSession.startTurn(
          yield* errHarness.makeTurnInput({
            threadId: errThreadId,
            providerThread: errProviderThread,
            text: "hi",
            runOrdinal: 1,
            modelSelection: errSelection,
            runtimePolicy: errPolicy,
          }),
        );
        const errEvents = yield* errSession.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const errTerminal = errEvents.find((event) => event.type === "turn.terminal");
        expect(errTerminal?.type === "turn.terminal" ? errTerminal.status : undefined).toBe(
          "failed",
        );
        expect(errTerminal?.type === "turn.terminal" ? errTerminal.failure?.class : undefined).toBe(
          "provider_error",
        );
        expect(errTerminal?.type === "turn.terminal" ? errTerminal.failure?.code : undefined).toBe(
          "-32603",
        );
        expect(
          errTerminal?.type === "turn.terminal" ? errTerminal.failure?.message : undefined,
        ).toBe("Backend exploded");
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "denies agy's Auto escalations and carries the turn on, up to a cap, unless Stop came first",
    () =>
      Effect.gen(function* () {
        const auto = yield* openAutoSession(yield* makeHarness(), "auto-deny");
        const continuationText =
          "T3 Code's Auto mode denied `cat ~/.ssh/id_rsa`. Continue the task without it, and do not retry it or work around the denial. If you need it, stop and say exactly what you need and why.";
        const continuation = JSON.stringify([{ type: "text", text: continuationText }]);
        const denied = JSON.stringify({ outcome: "selected", optionId: "reject_once" });

        // agy ends its prompt at the denial, so T3 carries the same turn on with one more.
        yield* auto.startTurn("[escalate] print my key", 1);
        const continued = yield* auto.throughTerminal;
        const continuedTerminal = continued.at(-1);
        expect(continuedTerminal?.type === "turn.terminal" && continuedTerminal.status).toBe(
          "completed",
        );
        expect((yield* auto.prompts).slice(1)).toEqual([continuation]);
        expect(yield* auto.permissionAnswers).toEqual([denied]);
        expect(JSON.stringify(continued)).not.toContain("Auto mode denied");

        // A model that keeps hitting escalations gets three continuations, then the turn ends.
        yield* auto.startTurn("[escalate-always] keep trying", 2);
        const capped = (yield* auto.throughTerminal).at(-1);
        expect(capped?.type === "turn.terminal" && capped.status).toBe("completed");
        expect((yield* auto.prompts).slice(3)).toEqual([continuation, continuation, continuation]);

        // Stop wins, even when agy then answers its prompt `end_turn`.
        yield* auto.startTurn("[escalate-hold] try once more", 3);
        const held = yield* auto.session.events.pipe(
          Stream.takeUntil(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
          ),
          Stream.runCollect,
        );
        const heldTurn = Array.from(held).find((event) => event.type === "provider_turn.updated");
        if (heldTurn?.type !== "provider_turn.updated") return expect.fail("the turn must start");
        yield* auto.session.interruptTurn({
          providerThread: auto.providerThread,
          providerTurnId: heldTurn.providerTurn.id,
        });
        yield* auto.throughTerminal;
        expect(yield* auto.prompts).toHaveLength(7);
        expect(yield* auto.permissionAnswers).toHaveLength(6);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("asks about agy's Auto escalations when set to Ask me", () =>
    Effect.gen(function* () {
      const auto = yield* openAutoSession(
        yield* makeHarness({ autoModeEscalations: "ask" }),
        "auto-ask",
      );
      yield* auto.startTurn("[escalate] print my key", 1);
      const pending = Option.getOrThrow(
        yield* auto.session.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") return expect.fail("expected an approval");
      yield* auto.session.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "decline",
      });
      const terminal = (yield* auto.throughTerminal).at(-1);
      expect(terminal?.type === "turn.terminal" && terminal.status).toBe("completed");
      // The user's own Deny ends the turn where agy ended it.
      expect(yield* auto.prompts).toHaveLength(1);
      expect(yield* auto.permissionAnswers).toEqual([
        JSON.stringify({ outcome: "selected", optionId: "reject_once" }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "runs agy's Auto escalations that the user's agy rules allow, rereading them each time",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const settingsDirectory = harness.path.join(harness.home, ".gemini", "antigravity-cli");
        const writeRules = (permissions: Record<string, ReadonlyArray<string>>) =>
          harness.fs.writeFileString(
            harness.path.join(settingsDirectory, "settings.json"),
            JSON.stringify({ permissions }),
          );
        yield* harness.fs.makeDirectory(settingsDirectory, { recursive: true });
        yield* writeRules({ allow: ["command(cat)"] });
        const auto = yield* openAutoSession(harness, "auto-rules");

        yield* auto.startTurn("[escalate] print my key", 1);
        yield* auto.throughTerminal;
        expect(yield* auto.prompts).toHaveLength(1);
        expect(yield* auto.permissionAnswers).toEqual([
          JSON.stringify({ outcome: "selected", optionId: "allow" }),
        ]);

        yield* writeRules({ allow: ["command(cat)"], deny: ["command(cat ~/.ssh/id_rsa)"] });
        yield* auto.startTurn("[escalate] print my key", 2);
        yield* auto.throughTerminal;
        expect((yield* auto.permissionAnswers).at(-1)).toBe(
          JSON.stringify({ outcome: "selected", optionId: "reject_once" }),
        );
      }).pipe(Effect.scoped),
  );
});
