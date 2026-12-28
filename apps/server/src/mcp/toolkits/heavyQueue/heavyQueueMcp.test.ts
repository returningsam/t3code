// oxlint-disable effecttsgo/node-builtin-import -- Creates real temp workspace directories for subprocess cwd checks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../../../config.ts";
import * as HeavyQueueService from "../../../heavyQueue/HeavyQueueService.ts";
import { HEAVY_JOBS_LOCKED_ENV } from "../../../heavyQueue/heavyQueueCore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as HeavyQueueHandlers from "./handlers.ts";
import { HeavyQueueToolkit } from "./tools.ts";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[HEAVY_JOBS_LOCKED_ENV];
  return env;
}

const makeTestHarness = (options: {
  readonly enabled: boolean;
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threadRuntimeMode?: RuntimeMode;
  readonly threadInteractionMode?: ProviderInteractionMode;
  readonly threadWorktreePath?: string | null;
  readonly projectWorkspaceRoot: string;
  readonly lockPath: string;
  readonly holderPath: string;
}) =>
  Effect.gen(function* () {
    const settingsContext = yield* Layer.build(
      ServerSettings.layerTest({
        worktreeWorkflowEnabled: options.enabled,
      }),
    );
    const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
    const configLayer = ServerConfig.layerTest(options.projectWorkspaceRoot, {
      prefix: "t3-heavy-mcp-",
    }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

    const heavyQueueLayer = HeavyQueueService.layerWithOptions({
      lockPath: options.lockPath,
      holderPath: options.holderPath,
      env: cleanEnv(),
    }).pipe(Layer.provide(Layer.succeedContext(settingsContext)), Layer.provide(configLayer));

    const projectRecord: Project = {
      id: ProjectId.make("project:mcp-test"),
      title: "MCP Test Project",
      workspaceRoot: options.projectWorkspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    };

    const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(threadId, {
            runtimeMode: options.threadRuntimeMode ?? "full-access",
            interactionMode: options.threadInteractionMode ?? "default",
          }),
          worktreePath: options.threadWorktreePath ?? null,
        }),
    });

    const projectsLayer = Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome(projectRecord),
    });

    const authLayers =
      options.scope.thread !== undefined
        ? Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                token === "testToken"
                  ? (options.scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          })
        : Layer.mergeAll(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () => Effect.undefined,
            }),
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: () => Effect.succeed(options.scope),
            }),
          );

    const serverLayer = McpHttpServer.layerMcpTransport(
      McpHttpServer.toolkitRegistration(HeavyQueueToolkit, HeavyQueueHandlers.layer),
    ).pipe(
      Layer.provide(Layer.succeedContext(settingsContext)),
      Layer.provide(threadsLayer),
      Layer.provide(projectsLayer),
      Layer.provide(heavyQueueLayer),
      Layer.provide(authLayers),
    );

    yield* HttpRouter.serve(serverLayer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.build);
    const httpClient = yield* HttpClient.HttpClient;

    const rpc = (method: string, params: object) =>
      Effect.gen(function* () {
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: "Bearer testToken",
        };
        const initialize = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        const response = yield* httpClient.post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialize.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
            "application/json",
          ),
        });
        return (yield* response.json) as {
          readonly result?: {
            readonly tools?: ReadonlyArray<{ readonly name: string }>;
            readonly isError?: boolean;
            readonly structuredContent?: Record<string, unknown>;
            readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
          };
          readonly error?: { readonly code: number; readonly message: string };
        };
      });

    return { settings, rpc };
  });

const makeThreadScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-local"),
  requestNamespace: "testToken",
  thread: {
    threadId: ThreadId.make("thread:heavy-mcp"),
    providerSessionId: "testToken",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

it.effect(
  "hides and refuses t3_heavy_run and t3_heavy_status while worktreeWorkflowEnabled is off",
  () =>
    Effect.gen(function* () {
      const tmp = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-mcp-gate-")),
      );
      try {
        const { settings, rpc } = yield* makeTestHarness({
          enabled: false,
          scope: makeThreadScope(),
          projectWorkspaceRoot: tmp,
          lockPath: NodePath.join(tmp, "heavy.lock"),
          holderPath: NodePath.join(tmp, "heavy.holder"),
        });

        const listedOff = yield* rpc("tools/list", {});
        expect(listedOff.result?.tools?.map((t) => t.name)).toEqual([]);

        const runOff = yield* rpc("tools/call", {
          name: "t3_heavy_run",
          arguments: { command: [process.execPath, "-e", "console.log('hi')"] },
        });
        expect(runOff.error?.code).toBe(-32602);

        const statusOff = yield* rpc("tools/call", {
          name: "t3_heavy_status",
          arguments: {},
        });
        expect(statusOff.error?.code).toBe(-32602);

        yield* settings.updateSettings({ worktreeWorkflowEnabled: true });

        const listedOn = yield* rpc("tools/list", {});
        expect(listedOn.result?.tools?.map((t) => t.name).sort()).toEqual([
          "t3_heavy_run",
          "t3_heavy_status",
        ]);

        const statusOn = yield* rpc("tools/call", {
          name: "t3_heavy_status",
          arguments: {},
        });
        expect(statusOn.result?.isError).not.toBe(true);
        expect(statusOn.result?.structuredContent?.locked).toBe(false);

        const runOn = yield* rpc("tools/call", {
          name: "t3_heavy_run",
          arguments: {
            command: [process.execPath, "-e", "console.log(process.cwd())"],
          },
        });
        expect(runOn.result?.isError).not.toBe(true);
        expect(runOn.result?.structuredContent?.exitCode).toBe(0);
        expect(String(runOn.result?.structuredContent?.stdout ?? "").trim()).toBe(tmp);
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, NodeCrypto.layer),
      ),
    ),
);

it.effect.each([
  { label: "auto/default", runtimeMode: "auto" as const, interactionMode: "default" as const },
  {
    label: "auto-accept-edits/default",
    runtimeMode: "auto-accept-edits" as const,
    interactionMode: "default" as const,
  },
  {
    label: "approval-required/default",
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
  },
  {
    label: "full-access/plan",
    runtimeMode: "full-access" as const,
    interactionMode: "plan" as const,
  },
])("rejects t3_heavy_run for thread in $label mode", ({ runtimeMode, interactionMode }) =>
  Effect.gen(function* () {
    const tmp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-mcp-mode-")),
    );
    try {
      const { rpc } = yield* makeTestHarness({
        enabled: true,
        scope: makeThreadScope(),
        threadRuntimeMode: runtimeMode,
        threadInteractionMode: interactionMode,
        projectWorkspaceRoot: tmp,
        lockPath: NodePath.join(tmp, "heavy.lock"),
        holderPath: NodePath.join(tmp, "heavy.holder"),
      });

      const res = yield* rpc("tools/call", {
        name: "t3_heavy_run",
        arguments: { command: [process.execPath, "-e", "console.log('nope')"] },
      });
      expect(res.result?.isError).toBe(true);
      expect(JSON.stringify(res.result)).toContain("capability_denied");
      expect(JSON.stringify(res.result)).toContain(
        "run the same command as `t3 run --queue heavy -- <command>`. Don't run it outside the queue.",
      );
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("rejects t3_heavy_run for read-only MCP clients", () =>
  Effect.gen(function* () {
    const tmp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-mcp-ro-")),
    );
    try {
      const { rpc } = yield* makeTestHarness({
        enabled: true,
        scope: {
          environmentId: EnvironmentId.make("environment-local"),
          requestNamespace: "testToken",
          thread: undefined,
          client: {
            sessionId: "session:ro",
            label: "Read-only client",
            access: "read-only",
            linked: false,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        projectWorkspaceRoot: tmp,
        lockPath: NodePath.join(tmp, "heavy.lock"),
        holderPath: NodePath.join(tmp, "heavy.holder"),
      });
      const res = yield* rpc("tools/call", {
        name: "t3_heavy_run",
        arguments: { command: [process.execPath, "-e", "console.log('no')"], cwd: tmp },
      });
      expect(res.result?.isError).toBe(true);
      expect(JSON.stringify(res.result)).toContain("capability_denied");
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("rejects t3_heavy_run for linked MCP clients", () =>
  Effect.gen(function* () {
    const tmp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-mcp-linked-")),
    );
    try {
      const { rpc } = yield* makeTestHarness({
        enabled: true,
        scope: {
          environmentId: EnvironmentId.make("environment-local"),
          requestNamespace: "testToken",
          thread: undefined,
          client: {
            sessionId: "session:linked",
            label: "Linked Box",
            access: "full-access",
            linked: true,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        projectWorkspaceRoot: tmp,
        lockPath: NodePath.join(tmp, "heavy.lock"),
        holderPath: NodePath.join(tmp, "heavy.holder"),
      });
      const res = yield* rpc("tools/call", {
        name: "t3_heavy_run",
        arguments: { command: [process.execPath, "-e", "console.log('no')"], cwd: tmp },
      });
      expect(res.result?.isError).toBe(true);
      expect(JSON.stringify(res.result)).toContain("capability_denied");
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("defaults t3_heavy_run cwd to the calling thread's worktreePath", () =>
  Effect.gen(function* () {
    const tmp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-mcp-wt-")),
    );
    const wtDir = NodePath.join(tmp, "wt-branch");
    NodeFS.mkdirSync(wtDir, { recursive: true });
    try {
      const { rpc } = yield* makeTestHarness({
        enabled: true,
        scope: makeThreadScope(),
        threadWorktreePath: wtDir,
        projectWorkspaceRoot: tmp,
        lockPath: NodePath.join(tmp, "heavy.lock"),
        holderPath: NodePath.join(tmp, "heavy.holder"),
      });
      const wtRes = yield* rpc("tools/call", {
        name: "t3_heavy_run",
        arguments: { command: [process.execPath, "-e", "console.log(process.cwd())"] },
      });
      expect(wtRes.result?.isError).not.toBe(true);
      expect(wtRes.result?.structuredContent?.exitCode).toBe(0);
      expect(String(wtRes.result?.structuredContent?.stdout ?? "").trim()).toBe(wtDir);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer, NodeCrypto.layer)),
  ),
);
