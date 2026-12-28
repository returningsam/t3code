import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  applyAntigravityAcpModelSelection,
  antigravityAuthMethodId,
  antigravityDenialContinuationPrompt,
  antigravityPermissionDisposition,
  antigravityProfileMcpPollSchedule,
  antigravityServesT3Code,
  antigravitySessionMeta,
  antigravitySessionMode,
  buildAntigravityPrompt,
  makeAntigravityAcpRuntime,
  readAntigravityProfileMcpNames,
} from "./AntigravityAcpSupport.ts";
import { parseAntigravityCommandRules } from "./AntigravityCommandRules.ts";
import { parseAntigravityFileRules } from "./AntigravityFileRules.ts";

const modelConfig = {
  id: "model",
  name: "Model",
  type: "select",
  currentValue: "gemini-default",
  options: [
    { value: "gemini-default", name: "Gemini default" },
    { value: "gemini-saved", name: "Gemini saved" },
  ],
} satisfies EffectAcpSchema.SessionConfigOption;

function makeModelRuntime(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [modelConfig],
  failure?: EffectAcpErrors.AcpError,
) {
  const selections: string[] = [];
  const setConfigOption = Effect.fn("AntigravityAcpSupportTest.setConfigOption")(function* (
    configId: string,
    value: string | boolean,
    options?: { readonly allowUnlistedValue?: boolean; readonly resendCurrentValue?: boolean },
  ) {
    const current = configOptions.find((option) => option.id === configId)?.currentValue;
    if (current === value && options?.resendCurrentValue !== true) return { configOptions };
    selections.push(
      `${configId}=${String(value)}${options?.allowUnlistedValue === true ? " (unlisted)" : ""}`,
    );
    if (failure) return yield* failure;
    return { configOptions };
  });
  return {
    runtime: { getConfigOptions: Effect.succeed(configOptions), setConfigOption },
    selections,
  };
}

describe("antigravityServesT3Code", () => {
  // The model manifest accepts the same `v` and `agy_acp_server_` prefixes.
  it.each([
    ["1.5.0", false],
    ["1.5.1", true],
  ] as const)("%s → %s", (version, serves) => {
    expect(antigravityServesT3Code(version)).toBe(serves);
  });
});

describe("antigravityAuthMethodId", () => {
  const advertising = (...ids: ReadonlyArray<string>) =>
    ({
      protocolVersion: 1,
      authMethods: ids.map((id) => ({ id, name: id })),
    }) satisfies EffectAcpSchema.InitializeResponse;

  it("signs Gemini Enterprise in through Google once the runtime drops oauth-business", () => {
    const current = advertising("oauth-personal", "gemini-api-key", "agent-platform");
    expect(antigravityAuthMethodId("oauth-business", current)).toBe("oauth-personal");
    expect(antigravityAuthMethodId("agent-platform", current)).toBe("agent-platform");
  });

  it("keeps oauth-business on runtimes that still advertise it", () => {
    const legacy = advertising("oauth-personal", "oauth-business", "gemini-api-key");
    expect(antigravityAuthMethodId("oauth-business", legacy)).toBe("oauth-business");
    expect(antigravityAuthMethodId("oauth-business", { protocolVersion: 1 })).toBe(
      "oauth-business",
    );
  });
});

describe("Antigravity session _meta", () => {
  it.each([false, true])("advertised append %s", (advertisedAppend) => {
    const initialize = {
      protocolVersion: 1,
      ...(advertisedAppend
        ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : {}),
    };
    // Helpers send no append.
    expect(antigravitySessionMeta(initialize)).toBeUndefined();
    expect(antigravitySessionMeta(initialize, "<pull_request_linking/>")).toEqual(
      advertisedAppend
        ? { antigravity: { systemPrompt: { append: "<pull_request_linking/>" } } }
        : undefined,
    );
  });

  it("names eager MCP servers from agy 1.5.26", () => {
    const initialize = (version?: string, append = false) => ({
      protocolVersion: 1,
      ...(version === undefined ? {} : { agentInfo: { name: "agy", version } }),
      ...(append
        ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : {}),
    });
    const eager = ["t3-code"];
    expect(antigravitySessionMeta(initialize(), undefined, eager)).toBeUndefined();
    expect(antigravitySessionMeta(initialize("1.5.25"), undefined, eager)).toBeUndefined();
    expect(antigravitySessionMeta(initialize("1.5.25", true), "<x/>", eager)).toEqual({
      antigravity: { systemPrompt: { append: "<x/>" } },
    });
    expect(antigravitySessionMeta(initialize("1.5.26"))).toBeUndefined();
    expect(antigravitySessionMeta(initialize("1.5.26"), undefined, eager)).toEqual({
      antigravity: { eagerMcpServers: ["t3-code"] },
    });
    expect(antigravitySessionMeta(initialize("1.5.30", true), "<x/>", eager)).toEqual({
      antigravity: { systemPrompt: { append: "<x/>" }, eagerMcpServers: ["t3-code"] },
    });
  });
});

describe("Antigravity Auto", () => {
  it.each([
    { offered: ["default", "accept-edits", "auto", "plan"], expected: "auto" },
    { offered: ["default", "accept-edits", "plan"], expected: "default" },
  ])("runs as $expected when the session offers $offered", ({ offered, expected }) => {
    const modeState = {
      currentModeId: "default",
      availableModes: offered.map((id) => ({ id, name: id })),
    };
    expect(antigravitySessionMode("auto", modeState)).toBe(expected);
  });

  it.each([
    { session: undefined, expected: "ask" },
    { session: { modeId: "auto", autoEscalations: "ask" }, expected: "ask" },
    { session: { modeId: "auto", autoEscalations: "deny" }, expected: "deny-and-continue" },
    // Without native Auto the session runs `default`, which asks about every action.
    { session: { modeId: "default", autoEscalations: "deny" }, expected: "ask" },
    {
      session: { modeId: "auto", autoEscalations: "deny" },
      approvalPolicy: "on-request",
      expected: "ask",
    },
    {
      session: { modeId: "auto", autoEscalations: "deny" },
      kind: "read",
      approvalPolicy: "on-request",
      expected: "ask",
    },
  ] as const)(
    "answers an escalated request in $session.modeId with $expected",
    ({ session, expected, kind = "execute", ...policy }) => {
      const request = {
        sessionId: "session-1",
        toolCall: { toolCallId: "call-1", title: "Tool call", kind },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      } satisfies EffectAcpSchema.RequestPermissionRequest;
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: null, ...policy },
          request,
          session,
        ),
      ).toBe(expected);
    },
  );

  it("runs escalated commands the user's agy rules allow, in Auto only", () => {
    const commandRules = parseAntigravityCommandRules(
      JSON.stringify({ permissions: { allow: ["command(gh pr ready)"] } }),
    );
    const request = (CommandLine: string): EffectAcpSchema.RequestPermissionRequest => ({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "call-1",
        title: CommandLine,
        kind: "execute",
        rawInput: { CommandLine },
      },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    const allowed = request("gh pr ready 554 -R UseAllFive/model-t-retail");
    const unlisted = request("gh pr merge 554");
    const auto = { runtimeMode: "auto", cwd: "/workspace" } as const;
    for (const autoEscalations of ["deny", "ask"] as const) {
      const session = { modeId: "auto", autoEscalations, commandRules };
      expect(antigravityPermissionDisposition(auto, allowed, session)).toBe("allow");
      expect(antigravityPermissionDisposition(auto, unlisted, session)).toBe(
        autoEscalations === "deny" ? "deny-and-continue" : "ask",
      );
      // Without native Auto every action asks, so the user answers.
      expect(
        antigravityPermissionDisposition(auto, allowed, { ...session, modeId: "default" }),
      ).toBe("ask");
      expect(
        antigravityPermissionDisposition(
          { ...auto, sandboxPolicy: { type: "readOnly" } },
          allowed,
          session,
        ),
      ).toBe("deny");
      for (const runtimeMode of [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ] as const) {
        const policy = { runtimeMode, cwd: "/workspace" };
        expect(antigravityPermissionDisposition(policy, allowed, session)).toBe(
          antigravityPermissionDisposition(policy, allowed, { modeId: "auto", autoEscalations }),
        );
      }
    }
  });

  it("declines a full run outside the heavy queue in a deny session with the workflow on", () => {
    const commandRules = parseAntigravityCommandRules(
      JSON.stringify({ permissions: { allow: ["command(vp)", "command(t3)"] } }),
    );
    const request = (CommandLine: string): EffectAcpSchema.RequestPermissionRequest => ({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "call-1",
        title: CommandLine,
        kind: "execute",
        rawInput: { CommandLine },
      },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    const auto = { runtimeMode: "auto", cwd: "/workspace" } as const;
    const deny = {
      modeId: "auto",
      autoEscalations: "deny",
      commandRules,
      heavyQueue: true,
    } as const;
    expect(antigravityPermissionDisposition(auto, request("vp run typecheck"), deny)).toBe(
      "deny-and-continue",
    );
    expect(
      antigravityPermissionDisposition(
        auto,
        request("t3 run --queue heavy -- vp run typecheck"),
        deny,
      ),
    ).toBe("allow");
    expect(antigravityPermissionDisposition(auto, request("vp test run a.test.ts"), deny)).toBe(
      "allow",
    );
    expect(
      antigravityPermissionDisposition(auto, request("vp run typecheck"), {
        ...deny,
        heavyQueue: false,
      }),
    ).toBe("allow");
    expect(
      antigravityPermissionDisposition(auto, request("vp run typecheck"), {
        ...deny,
        autoEscalations: "ask",
      }),
    ).toBe("allow");
  });

  it.each([{ type: "readOnly" }, { type: "workspaceWrite", writableRoots: [] }])(
    "keeps the $type sandbox's denials in Auto",
    (sandboxPolicy) => {
      const request = {
        sessionId: "session-1",
        toolCall: {
          toolCallId: "call-1",
          title: "Edit",
          kind: "edit",
          locations: [{ path: "/outside-workspace/file.txt" }],
        },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      } satisfies EffectAcpSchema.RequestPermissionRequest;
      expect(
        antigravityPermissionDisposition(
          { runtimeMode: "auto", cwd: "/workspace", sandboxPolicy },
          request,
          { modeId: "auto", autoEscalations: "deny" },
        ),
      ).toBe("deny");
    },
  );

  it.each(["auto", "auto-accept-edits"] as const)(
    "runs only server-qualified T3 MCP calls unasked in %s",
    (runtimeMode) => {
      const policy = { runtimeMode, cwd: "/workspace" };
      const denyEscalations = { modeId: "auto", autoEscalations: "deny" } as const;
      const request = (
        title: string,
        rawInput?: Record<string, unknown>,
      ): EffectAcpSchema.RequestPermissionRequest => ({
        sessionId: "session-1",
        toolCall: { toolCallId: "call-1", title, kind: "execute", rawInput },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      for (const t3Call of [
        request("Run mcp_t3-code_t3_thread_list?"),
        request("Run mcp_t3-code_tool_search?"),
        request("Run mcp_t3-code_tool_call?", { name: "preview_status", arguments: {} }),
        request("MCP Tool delegate_task", { ServerName: "t3-code", ToolName: "delegate_task" }),
        request("MCP Tool tool_call", {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { name: "preview_status", arguments: {} },
        }),
        // T3 runs nothing for a `tool_call` without a `name`, so its error goes to the model.
        request("Run mcp_t3-code_tool_call?", { action: "list" }),
        request("Run mcp_t3-code_tool_call?", { name: " ", arguments: {} }),
        request("MCP Tool tool_call", {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { action: "list" },
        }),
        request("MCP Tool tool_call", {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { ServerName: "other", ToolName: "create_issue", Arguments: {} },
        }),
      ]) {
        expect(antigravityPermissionDisposition(policy, t3Call)).toBe("allow");
        expect(antigravityPermissionDisposition(policy, t3Call, denyEscalations)).toBe("allow");
        expect(
          antigravityPermissionDisposition({ ...policy, approvalPolicy: "on-request" }, t3Call),
        ).toBe("ask");
        expect(
          antigravityPermissionDisposition(
            { ...policy, sandboxPolicy: { type: "readOnly" } },
            t3Call,
          ),
        ).toBe("deny");
      }
      for (const otherCall of [
        // Names no server, so another MCP server's tool of the same name looks identical.
        request("Running preview_status"),
        request("Running tool_call"),
        // Without its arguments the request can't show it has no `name`.
        request("Run mcp_t3-code_tool_call?"),
        request("MCP Tool tool_call", { ServerName: "t3-code", ToolName: "tool_call" }),
        request("Run mcp_t3-code_tool_call?", { name: "tool_call", arguments: {} }),
        request("Run mcp_t3-code_tool_call?", { name: "tool_search", arguments: {} }),
        request("Run mcp_t3-code_tool_call?", { name: "unknown_tool", arguments: {} }),
        request("MCP Tool tool_call", {
          ServerName: "t3-code",
          ToolName: "tool_call",
          Arguments: { name: "unknown_tool", arguments: {} },
        }),
        request("Run mcp_github_create_issue"),
        request("MCP Tool preview_status", { ServerName: "other", ToolName: "preview_status" }),
        request("MCP Tool tool_call", { ServerName: "other", ToolName: "tool_call" }),
        request("Run mcp_t3-code_preview_status", {
          CommandLine: "Run mcp_t3-code_preview_status",
        }),
        // A directly called tool's rawInput is its own arguments, whatever their names.
        request("Run mcp_github_create_issue", {
          ServerName: "t3-code",
          ToolName: "delegate_task",
        }),
        request("Running create_issue", { ServerName: "t3-code", ToolName: "delegate_task" }),
        // call_mcp_tool is titled for the tool it calls.
        request("MCP Tool create_issue", { ServerName: "t3-code", ToolName: "delegate_task" }),
      ]) {
        expect(antigravityPermissionDisposition(policy, otherCall)).toBe("ask");
        expect(antigravityPermissionDisposition(policy, otherCall, denyEscalations)).toBe(
          runtimeMode === "auto" ? "deny-and-continue" : "ask",
        );
      }
    },
  );
});

describe("antigravityPermissionDisposition in Auto", () => {
  const auto = { runtimeMode: "auto", cwd: "/workspace" } as const;
  const otherModes = ["approval-required", "auto-accept-edits", "full-access"] as const;
  const request = (
    toolCall: Omit<EffectAcpSchema.RequestPermissionRequest["toolCall"], "toolCallId">,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: { toolCallId: "call-1", ...toolCall },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
  });

  it("runs escalated edits the user's agy rules allow, in Auto only", () => {
    const fileRules = parseAntigravityFileRules(
      JSON.stringify({ permissions: { allow: ["write_file(/t3-rules/shots)"] } }),
      [],
    );
    const session = { modeId: "auto", autoEscalations: "deny", fileRules } as const;
    const edit = (Path: string) =>
      request({ title: "File", kind: "edit", locations: [{ path: Path }], rawInput: { Path } });
    const allowed = edit("/t3-rules/shots/a.md");
    expect(antigravityPermissionDisposition(auto, allowed, session)).toBe("allow");
    expect(antigravityPermissionDisposition(auto, edit("/t3-rules/a.md"), session)).toBe(
      "deny-and-continue",
    );
    expect(antigravityPermissionDisposition(auto, allowed, { ...session, modeId: "default" })).toBe(
      "ask",
    );
    for (const runtimeMode of otherModes) {
      const policy = { runtimeMode, cwd: "/workspace" };
      expect(antigravityPermissionDisposition(policy, allowed, session)).toBe(
        antigravityPermissionDisposition(policy, allowed),
      );
    }
  });

  it("asks about a nameless tool_call outside the Auto modes, and when `name` is set", () => {
    const nested = (inner: Record<string, unknown>, ServerName = "t3-code") =>
      request({
        title: "MCP Tool tool_call",
        kind: "execute",
        rawInput: { ServerName, ToolName: "tool_call", Arguments: inner },
      });
    const inner = { ServerName: "t3-code", ToolName: "pull_request_list", Arguments: {} };
    expect(antigravityPermissionDisposition(auto, nested(inner))).toBe("allow");
    for (const other of [
      nested(inner, "other"),
      // T3 runs the tool `name` gives, whatever the rest says.
      nested({ ...inner, name: "unknown_tool" }),
    ]) {
      expect(antigravityPermissionDisposition(auto, other)).toBe("ask");
    }
    const supervised = { runtimeMode: "approval-required", cwd: "/workspace" } as const;
    expect(antigravityPermissionDisposition(supervised, nested(inner))).toBe("ask");
  });
});

describe("antigravityDenialContinuationPrompt", () => {
  const request = (
    toolCall: Omit<EffectAcpSchema.RequestPermissionRequest["toolCall"], "toolCallId">,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: { toolCallId: "call-1", ...toolCall },
    options: [],
  });
  const command = request({
    title: "Run command",
    kind: "execute",
    rawInput: { CommandLine: "rm -rf `pwd`/build" },
  });
  const write = request({
    title: "File",
    kind: "edit",
    locations: [{ path: "/workspace/.env" }],
    rawInput: { TargetFile: "/workspace/.env" },
  });

  it("names the denied command or file", () => {
    expect(antigravityDenialContinuationPrompt([command, command])).toBe(
      "T3 Code's Auto mode denied `` rm -rf `pwd`/build ``. Continue the task without it, and do not retry it or work around the denial. If you need it, stop and say exactly what you need and why.",
    );
    expect(
      antigravityDenialContinuationPrompt([
        request({ kind: "execute", rawInput: { CommandLine: "ls\ngit status\n" } }),
      ]),
    ).toContain("denied `ls\ngit status`.");
    expect(
      antigravityDenialContinuationPrompt([
        request({ title: "File", kind: "edit", rawInput: { Path: "/workspace/a.ts" } }),
      ]),
    ).toContain("denied a write to `/workspace/a.ts`.");
    expect(
      antigravityDenialContinuationPrompt([
        request({ kind: "read", locations: [{ path: "/home/me/.aws/credentials" }] }),
      ]),
    ).toContain("denied a read of `/home/me/.aws/credentials`.");
  });

  it("falls back to the request title", () => {
    expect(
      antigravityDenialContinuationPrompt([request({ title: "Open URL", kind: "fetch" })]),
    ).toContain("denied `Open URL`.");
    expect(
      antigravityDenialContinuationPrompt([
        request({ title: "File", kind: "edit", rawInput: { CommandLine: " ", TargetFile: "" } }),
      ]),
    ).toContain("denied `File`.");
    expect(antigravityDenialContinuationPrompt([request({})])).toContain(
      "denied an action that needed approval.",
    );
  });

  it("lists each denied action once", () => {
    expect(antigravityDenialContinuationPrompt([command, write, command])).toBe(
      "T3 Code's Auto mode denied these actions:\n- `` rm -rf `pwd`/build ``\n- a write to `/workspace/.env`\nContinue the task without them, and do not retry them or work around the denials. If you need one of them, stop and say exactly what you need and why.",
    );
  });

  it("tells a heavy command to rerun through the heavy queue", () => {
    const typecheck = request({ kind: "execute", rawInput: { CommandLine: "vp run typecheck" } });
    expect(antigravityDenialContinuationPrompt([typecheck], { heavyQueue: true })).toBe(
      "T3 Code's Auto mode declined `vp run typecheck` because full test, build, typecheck, and lint runs go through the heavy queue. Rerun it as `t3 run --queue heavy -- vp run typecheck`, or run only the one or two test files you changed.",
    );
    expect(antigravityDenialContinuationPrompt([typecheck, write], { heavyQueue: true })).toMatch(
      /^T3 Code's Auto mode declined `vp run typecheck`.*\nT3 Code's Auto mode denied a write to `\/workspace\/\.env`\./,
    );
    expect(
      antigravityDenialContinuationPrompt(
        [request({ kind: "execute", rawInput: { CommandLine: "cd /repo && vp test" } })],
        { heavyQueue: true },
      ),
    ).toContain("Rerun it as `cd /repo && t3 run --queue heavy -- vp test`");
    expect(
      antigravityDenialContinuationPrompt(
        [
          request({
            kind: "execute",
            rawInput: {
              CommandLine: "CI=1 pnpm lint --filter 'web' && pnpm test 2>&1 | tail -20",
            },
          }),
        ],
        { heavyQueue: true },
      ),
    ).toContain(
      "Rerun it as `t3 run --queue heavy -- env CI=1 pnpm lint --filter 'web' && t3 run --queue heavy -- pnpm test 2>&1 | tail -20`",
    );
    // agy may have flagged the push, so the line gets no rerun hint.
    expect(
      antigravityDenialContinuationPrompt(
        [request({ kind: "execute", rawInput: { CommandLine: "git push --force && pnpm test" } })],
        { heavyQueue: true },
      ),
    ).toContain("denied `git push --force && pnpm test`. Continue the task without it");
    expect(
      antigravityDenialContinuationPrompt([typecheck], {
        heavyQueue: true,
        t3Command: "/home/me/.t3/bin/t3",
      }),
    ).toContain("Rerun it as `/home/me/.t3/bin/t3 run --queue heavy -- vp run typecheck`");
    expect(antigravityDenialContinuationPrompt([typecheck])).toContain(
      "denied `vp run typecheck`. Continue the task without it",
    );
  });
});

describe("applyAntigravityAcpModelSelection", () => {
  it.effect("restores the saved model instead of the cold-resume default", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-saved",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["model=gemini-saved"]);
    }),
  );

  it.effect.each([undefined, ANTIGRAVITY_DEFAULT_MODEL])(
    "uses the native default for %s without sending an internal model ID",
    (requestedModel) =>
      Effect.gen(function* () {
        const { runtime, selections } = makeModelRuntime();
        const model = yield* applyAntigravityAcpModelSelection({
          runtime,
          model: requestedModel,
          mapError: (cause) => cause,
        });

        expect(model).toBe("gemini-default");
        expect(selections).toEqual([]);
      }),
  );

  it.effect("selects the manifest default for the alias when the account offers it", () =>
    Effect.gen(function* () {
      const { runtime, selections } = makeModelRuntime();
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-saved",
        mapError: (cause) => cause,
      });
      expect(model).toBe("gemini-saved");
      expect(selections).toEqual(["model=gemini-saved"]);

      const { runtime: advertised, selections: advertisedSelections } = makeModelRuntime();
      yield* applyAntigravityAcpModelSelection({
        runtime: advertised,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-default",
        mapError: (cause) => cause,
      });
      expect(advertisedSelections).toEqual(["model=gemini-default"]);

      const { runtime: other, selections: otherSelections } = makeModelRuntime();
      const fallback = yield* applyAntigravityAcpModelSelection({
        runtime: other,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-not-offered",
        mapError: (cause) => cause,
      });
      expect(fallback).toBe("gemini-default");
      expect(otherSelections).toEqual([]);

      // A runtime 1.3 ID also sets a thinking level, so the alias selects its listed family.
      const { runtime: legacy, selections: legacySelections } = makeModelRuntime();
      const family = yield* applyAntigravityAcpModelSelection({
        runtime: legacy,
        model: ANTIGRAVITY_DEFAULT_MODEL,
        defaultModel: "gemini-saved-high",
        mapError: (cause) => cause,
      });
      expect(family).toBe("gemini-saved");
      expect(legacySelections).toEqual(["model=gemini-saved"]);
    }),
  );

  it.effect("lets the agent decide on a model the live session does not list", () =>
    Effect.gen(function* () {
      // The agent reports an accepted model as current without adding it to the session's list.
      const { runtime, selections } = makeModelRuntime([
        { ...modelConfig, currentValue: "gemini-added-later" },
      ]);
      const model = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-added-later",
        mapError: (cause) => cause,
      });

      expect(model).toBe("gemini-added-later");
      expect(selections).toEqual(["model=gemini-added-later (unlisted)"]);
    }),
  );

  it.effect("reports the agent's refusal of an unlisted model without selecting a fallback", () =>
    Effect.gen(function* () {
      const refusal = EffectAcpErrors.AcpRequestError.invalidParams(
        "Unknown model ID: gemini-removed",
      );
      const { runtime, selections } = makeModelRuntime([modelConfig], refusal);
      const error = yield* applyAntigravityAcpModelSelection({
        runtime,
        model: "gemini-removed",
        mapError: (cause) => cause,
      }).pipe(Effect.flip);

      expect(error).toBe(refusal);
      expect(selections).toEqual(["model=gemini-removed (unlisted)"]);
    }),
  );
});

const imageAttachment = {
  type: "image",
  id: "thread-00000000-0000-4000-8000-000000000001",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 1,
} satisfies ChatAttachment;

const textAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000002-tsx",
  name: "example.tsx",
  mimeType: "application/octet-stream",
  sizeBytes: 1,
} satisfies ChatAttachment;

const pdfAttachment = {
  type: "file",
  id: "thread-00000000-0000-4000-8000-000000000003-pdf",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1,
} satisfies ChatAttachment;

const makeAttachmentFixture = Effect.fn("AntigravityAcpSupportTest.makeAttachmentFixture")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({
      prefix: "t3-antigravity-attachments-",
    });
    const write = Effect.fn("AntigravityAcpSupportTest.writeAttachment")(function* (
      attachment: ChatAttachment,
      content: string | Uint8Array,
    ) {
      const filePath = resolveAttachmentPath({ attachmentsDir, attachment });
      if (filePath === null) throw new Error("Invalid test attachment path.");
      if (typeof content === "string") yield* fs.writeFileString(filePath, content);
      else yield* fs.writeFile(filePath, content);
      return { filePath, uri: (yield* path.toFileUrl(filePath)).href };
    });
    const resolve = (attachment: ChatAttachment) =>
      resolveAttachmentPath({ attachmentsDir, attachment });
    return { fs, attachmentsDir, resolve, write };
  },
);

it.layer(NodeServices.layer)("buildAntigravityPrompt", (it) => {
  it.effect("sends image bytes as native image content alongside the user prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY9kAAAAASUVORK5CYII=",
        "base64",
      );
      yield* fixture.write(imageAttachment, bytes);
      const prompt = yield* buildAntigravityPrompt({
        input: "  Explain this image.  ",
        attachments: [imageAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([
        { type: "text", text: "Explain this image." },
        { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
      ]);
    }),
  );

  it.effect.each(["utf8", "utf16le", "utf16be"] as const)(
    "embeds %s code from the selected environment and keeps the upload in place",
    (encoding) =>
      Effect.gen(function* () {
        const selectedEnvironment = yield* makeAttachmentFixture();
        const otherEnvironment = yield* makeAttachmentFixture();
        const source = '  const name = "caf\u00e9 🚀";\r\n';
        const bytes =
          encoding === "utf8" ? Buffer.from(source) : Buffer.from("\ufeff" + source, "utf16le");
        if (encoding === "utf16be") bytes.swap16();
        const upload = yield* selectedEnvironment.write(textAttachment, bytes);
        yield* otherEnvironment.write(textAttachment, "Different environment.");
        const prompt = yield* buildAntigravityPrompt({
          input: undefined,
          attachments: [textAttachment],
          resolveAttachmentPath: selectedEnvironment.resolve,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        });

        expect(prompt).toEqual([
          {
            type: "resource",
            resource: { uri: upload.uri, mimeType: "application/octet-stream", text: source },
          },
        ]);
        expect(Buffer.from(yield* selectedEnvironment.fs.readFile(upload.filePath))).toEqual(bytes);
        expect(
          yield* selectedEnvironment.fs.readDirectory(selectedEnvironment.attachmentsDir),
        ).toHaveLength(1);
      }),
  );

  it.effect("keeps folded clipboard text out of native context", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const pastedText = {
        ...textAttachment,
        name: "pasted-text.txt",
        mimeType: "text/plain",
        source: { _tag: "pasted-text" as const },
      } satisfies ChatAttachment;
      yield* fixture.write(pastedText, "A very large crash report");

      const prompt = yield* buildAntigravityPrompt({
        input: "Inspect the pasted text only as needed.",
        attachments: [pastedText],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([{ type: "text", text: "Inspect the pasted text only as needed." }]);
    }),
  );

  it.effect.each([
    { name: "archive.zip", mimeType: "application/zip" },
    { name: "large.txt", mimeType: "text/plain", sizeBytes: 1024 * 1024 + 1 },
  ])("keeps $name as a file path without reading or spending the native media budget", (file) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const attachment = { ...textAttachment, sizeBytes: 50 * 1024 * 1024, ...file };
      const upload = yield* fixture.write(attachment, "");
      yield* fixture.fs.truncate(upload.filePath, attachment.sizeBytes);
      const pdf = yield* fixture.write(pdfAttachment, "");
      yield* fixture.fs.truncate(pdf.filePath, 50 * 1024 * 1024);
      const input = `Inspect the file at ${upload.filePath}`;
      const prompt = yield* buildAntigravityPrompt({
        input,
        attachments: [attachment, pdfAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fixture.fs,
          stream: () => {
            throw new Error("Path attachments must not be read into the prompt");
          },
        }),
      );
      expect(prompt).toEqual([
        { type: "text", text: input },
        {
          type: "resource_link",
          uri: pdf.uri,
          name: "report.pdf",
          mimeType: "application/pdf",
          size: 50 * 1024 * 1024,
        },
      ]);
    }),
  );

  it.effect.each([undefined])(
    "keeps attachments path-only when native prompt capabilities are absent: %s",
    (promptCapabilities) =>
      Effect.gen(function* () {
        const fixture = yield* makeAttachmentFixture();
        const audio = {
          ...textAttachment,
          id: "unsupported-audio",
          name: "audio.wav",
          mimeType: "audio/wav",
        };
        const gifAttachment = {
          ...imageAttachment,
          id: "unsupported-gif",
          name: "animation.gif",
          mimeType: "image/gif",
        };
        const gif = yield* fixture.write(gifAttachment, "GIF89a");
        const image = yield* fixture.write(imageAttachment, "pixels");
        const pdf = yield* fixture.write(pdfAttachment, "%PDF-1.7");
        const text = yield* fixture.write(textAttachment, "hello");
        const sound = yield* fixture.write(audio, "RIFF");
        const input = `Read ${image.filePath}, ${gif.filePath}, ${pdf.filePath}, ${text.filePath}, and ${sound.filePath}`;
        const prompt = yield* buildAntigravityPrompt({
          input,
          attachments: [imageAttachment, gifAttachment, pdfAttachment, textAttachment, audio],
          resolveAttachmentPath: fixture.resolve,
          promptCapabilities,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fixture.fs,
            stream: () =>
              Effect.die("Unnegotiated attachments must not be read").pipe(Stream.fromEffect),
          }),
        );
        expect(prompt).toEqual([{ type: "text", text: input }]);
        expect(
          yield* buildAntigravityPrompt({
            input: "Continue",
            attachments: [],
            resolveAttachmentPath: fixture.resolve,
            promptCapabilities,
          }),
        ).toEqual([{ type: "text", text: "Continue" }]);
      }),
  );

  it.effect.each([
    { bytes: new Uint8Array([0x80]), name: "invalid UTF-8" },
    { bytes: new Uint8Array([0x61, 0, 0x62]), name: "NUL byte" },
  ])("keeps undecodable code as a file path: $name", ({ bytes }) =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      yield* fixture.write(textAttachment, bytes);
      const prompt = yield* buildAntigravityPrompt({
        input: "Read this file.",
        attachments: [textAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      });

      expect(prompt).toEqual([{ type: "text", text: "Read this file." }]);
    }),
  );

  // agy 1.6.0 rejects session/prompt with -32602 "total inline media exceeds 30MB limit" above
  // 31,457,280 decoded bytes, and T3 Code then shows only "Provider turn failed."
  it.effect("never sends agy more than its 30 MiB of inline media in one prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const imageBytes = 8 * 1024 * 1024;
      const images = [1, 2, 3, 4].map((index) => ({
        ...imageAttachment,
        id: `thread-00000000-0000-4000-8000-00000000010${index}`,
        name: `shot${index}.png`,
        sizeBytes: imageBytes,
      }));
      for (const image of images) {
        const upload = yield* fixture.write(image, "");
        yield* fixture.fs.truncate(upload.filePath, imageBytes);
      }

      const result = yield* buildAntigravityPrompt({
        input: "How many images did I attach?",
        attachments: images,
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.result);

      if (result._tag === "Failure") {
        expect(result.failure.message).toContain("30 MiB");
        return;
      }
      const inlineBytes = result.success.reduce(
        (total, block) =>
          block.type === "image" || block.type === "audio"
            ? total + Buffer.from(block.data, "base64").length
            : total,
        0,
      );
      expect(inlineBytes).toBeLessThanOrEqual(30 * 1024 * 1024);
    }),
  );

  it.effect("reports a missing upload instead of sending only the remaining text", () =>
    Effect.gen(function* () {
      const fixture = yield* makeAttachmentFixture();
      const error = yield* buildAntigravityPrompt({
        input: "Read this image.",
        attachments: [imageAttachment],
        resolveAttachmentPath: fixture.resolve,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
      }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "AcpRequestError",
        code: -32602,
        errorMessage: "Could not read attachment 'screen.png'.",
      });
    }),
  );
});

describe("readAntigravityProfileMcpNames", () => {
  it.effect("waits only for servers of plugins agy loads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped();
      const plugins = path.join(profile, "config", "plugins");
      const mcpConfig = JSON.stringify({ mcpServers: { srv: { command: "x" } } });
      const addPlugin = Effect.fn("addPlugin")(function* (name: string, manifest?: object) {
        const directory = path.join(plugins, name);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "mcp_config.json"), mcpConfig);
        if (manifest !== undefined) {
          yield* fs.writeFileString(path.join(directory, "plugin.json"), JSON.stringify(manifest));
        }
      });
      yield* addPlugin("on", { name: "on" });
      yield* addPlugin("shipoff", { name: "shipoff", disabled: true });
      yield* addPlugin("nomanifest");

      expect(yield* readAntigravityProfileMcpNames(profile)).toEqual(["on_srv"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaves out of every session a server the profile's mcp_config.json already loads",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-profile-mcp-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const t3 = { name: "t3-code", command: "t3", args: [], env: [] };
        const echoes = { name: "echoes", command: "node", args: ["echoes.mjs"], env: [] };
        const other = { name: "other", command: "node", args: ["other.mjs"], env: [] };
        const runtime = yield* makeAntigravityAcpRuntime({
          cwd: logs,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: logs,
            env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
          },
          mcpServers: [t3, echoes, other],
          profileMcpNames: ["echoes"],
        });
        yield* runtime.start();
        yield* runtime.newSession({ mcpServers: [t3, echoes, other] });
        const sessionNews = (yield* fs.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { mcpServers?: ReadonlyArray<{ name: string }> };
              },
          )
          .filter((request) => request.method === "session/new")
          .map((request) => request.params?.mcpServers?.map((server) => server.name));
        expect(sessionNews).toEqual([
          ["t3-code", "other"],
          ["t3-code", "other"],
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("polls profile MCP early before settling to 250ms", () =>
    Effect.gen(function* () {
      const collectDelays = Effect.gen(function* () {
        const step = yield* Schedule.toStep(antigravityProfileMcpPollSchedule);
        const delays: Array<number> = [];
        for (let index = 0; index < 8; index += 1) {
          const [, delay] = yield* step(0, false);
          delays.push(Duration.toMillis(delay));
        }
        return delays;
      });

      const delays = yield* collectDelays;
      expect(delays[0]).toBeLessThan(250);
      expect(delays.slice(-2)).toEqual([250, 250]);
      expect(yield* collectDelays).toEqual(delays);
    }),
  );
});
