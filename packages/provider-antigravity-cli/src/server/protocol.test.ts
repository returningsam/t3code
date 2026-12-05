import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  AGY_PROMPT_SLASH_COMMANDS,
  agyDeniedActionsNotice,
  agyLaunchArgs,
  agyPrintCommandArgs,
  buildAgyCliCommandNames,
  buildAgySlashCommands,
  formatAgyUsageMarkdown,
  isAgySignedOutOutput,
  matchAgyCliCommand,
  parseAgyEvent,
  parseAgyHelpCommands,
  parseAgyModelNameMap,
  parseAgyModels,
  parseAgyUsageResponse,
  parseAgyWindowDurationMins,
  resolveAgyLaunch,
} from "./protocol.ts";

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readFileString(
      yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const selection = (model: string, effort?: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("antigravityCli"),
  model,
  ...(effort === undefined ? {} : { options: [{ id: "effort", value: effort }] }),
});

describe("agy launch arguments", () => {
  it("skips agy's permission checks only in full access", () => {
    const launch = { model: undefined, effort: undefined } as const;
    assert.notInclude(
      agyLaunchArgs({ ...launch, runtimeMode: "approval-required" }),
      "--dangerously-skip-permissions",
    );
    assert.include(
      agyLaunchArgs({ ...launch, runtimeMode: "full-access" }),
      "--dangerously-skip-permissions",
    );
  });

  it("reads turns from stdin rather than taking a flag as the prompt", () => {
    const args = agyLaunchArgs(
      { model: "opus-5.5", effort: "high", runtimeMode: "approval-required" },
      "8959616d-63e2-4b3c-aea8-624c7e14633a",
    );
    assert.include(args, "-p=");
    assert.notInclude(args, "-p");
    assert.equal(args[args.indexOf("--conversation") + 1], "8959616d-63e2-4b3c-aea8-624c7e14633a");
  });
});

describe("agy models", () => {
  it.effect("groups effort variants into one model with an effort option", () =>
    Effect.gen(function* () {
      const models = parseAgyModels(yield* readFixture("models.txt"));
      assert.deepEqual(
        models.map((model) => [model.slug, model.name]),
        [
          ["gemini-3.8-flash", "Gemini 3.8 Flash"],
          ["gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite"],
          ["gemini-3.1-pro-high", "Gemini 3.1 Pro"],
          ["opus-5.5", "Claude Opus 5.5"],
        ],
      );
      const effort = (slug: string) => {
        const descriptor = models
          .find((model) => model.slug === slug)
          ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "effort");
        return descriptor?.type === "select"
          ? descriptor.options.map((option) => `${option.id}${option.isDefault ? "*" : ""}`)
          : [];
      };
      assert.deepEqual(effort("gemini-3.8-flash"), ["low", "medium", "high*"]);
      assert.deepEqual(effort("opus-5.5"), ["low", "medium", "high*", "max"]);
      assert.deepEqual(effort("gemini-3.1-pro-high"), []);
    }),
  );

  it.effect("passes the selected effort, or the model's default", () =>
    Effect.gen(function* () {
      const models = parseAgyModels(yield* readFixture("models.txt"));
      const launch = (modelSelection: ModelSelection) =>
        resolveAgyLaunch({ modelSelection, runtimeMode: "full-access", models });
      assert.deepInclude(launch(selection("opus-5.5", "max")), {
        model: "opus-5.5",
        effort: "max",
      });
      assert.deepInclude(launch(selection("opus-5.5")), { model: "opus-5.5", effort: "high" });
      assert.deepInclude(launch(selection("opus-5.5", "xhigh")), {
        model: "opus-5.5",
        effort: "high",
      });
      assert.deepInclude(launch(selection("gemini-3.1-pro-high", "high")), {
        model: "gemini-3.1-pro-high",
        effort: undefined,
      });
      assert.deepInclude(launch(selection("default")), { model: undefined, effort: undefined });
    }),
  );

  it("keeps a valid selected effort before agy's models load", () => {
    const launch = (modelSelection: ModelSelection) =>
      resolveAgyLaunch({ modelSelection, runtimeMode: "full-access", models: [] });
    assert.deepInclude(launch(selection("opus-5.5", "max")), { model: "opus-5.5", effort: "max" });
    assert.deepInclude(launch(selection("opus-5.5", "turbo")), { effort: undefined });
  });
});

describe("agy events", () => {
  it.effect("parses every line of a recorded turn", () =>
    Effect.gen(function* () {
      const lines = (yield* readFixture("full-access-command.ndjson")).trim().split("\n");
      const events = lines.map(parseAgyEvent);
      assert.isTrue(events.every((event) => event !== undefined));
      assert.equal(events[0]?.event, "init");
      assert.equal(events.at(-1)?.event, "result");
    }),
  );

  it("skips plain text and unknown events", () => {
    assert.isUndefined(parseAgyEvent("error: interrupted"));
    assert.isUndefined(parseAgyEvent('{"event":"heartbeat"}'));
  });

  it("suggests full access only where it would allow the denied action", () => {
    const denied = [{ action: "command", display_name: "RunCommand" }];
    const suggesting = agyDeniedActionsNotice(denied, { suggestFullAccess: true });
    const plain = agyDeniedActionsNotice(denied, { suggestFullAccess: false });
    assert.include(suggesting, "RunCommand");
    assert.include(suggesting, "Full access");
    assert.include(plain, "RunCommand");
    assert.notInclude(plain, "Full access");
    assert.isUndefined(agyDeniedActionsNotice([], { suggestFullAccess: true }));
  });

  it("recognizes agy's signed-out output", () => {
    assert.isTrue(
      isAgySignedOutOutput(
        "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.",
      ),
    );
    assert.isTrue(isAgySignedOutOutput("authentication failed or timed out"));
    assert.isFalse(isAgySignedOutOutput("invalid model selection"));
    assert.isFalse(isAgySignedOutOutput("Add a step to sign in the user"));
  });
});

describe("agy slash commands", () => {
  it.effect("parses /help JSON and excludes T3-owned commands from advertised slash commands", () =>
    Effect.gen(function* () {
      const cliCommands = parseAgyHelpCommands(yield* readFixture("help.json"));
      assert.isDefined(cliCommands);
      assert.deepEqual(cliCommands?.find((command) => command.name === "usage")?.aliases, [
        "quota",
      ]);
      const advertised = buildAgySlashCommands(cliCommands);
      const names = advertised.map((command) => command.name);
      for (const promptCommand of AGY_PROMPT_SLASH_COMMANDS) {
        assert.include(names, promptCommand.name);
      }
      assert.include(names, "usage");
      assert.include(names, "credits");
      assert.include(names, "changelog");
      assert.include(names, "config");
      assert.notInclude(names, "model");
      assert.notInclude(names, "clear");
      assert.notInclude(names, "btw");
      assert.notInclude(names, "side");

      const interceptNames = buildAgyCliCommandNames([
        ...(cliCommands ?? []),
        { name: "compact", aliases: ["plan"], description: "Conversation command" },
      ]);
      assert.isTrue(interceptNames.has("usage"));
      assert.isTrue(interceptNames.has("quota"));
      assert.isTrue(interceptNames.has("config"));
      assert.isTrue(interceptNames.has("settings"));
      assert.isFalse(interceptNames.has("model"));
      assert.isFalse(interceptNames.has("compact"));
      assert.isFalse(interceptNames.has("plan"));
    }),
  );

  it("handles Go nil slices serialized as JSON null in /help and usage payloads", () => {
    const help = parseAgyHelpCommands(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "help",
          data: {
            commands: [{ name: "usage", aliases: null, description: null }],
          },
        },
      }),
    );
    assert.deepEqual(help, [{ name: "usage", aliases: [] }]);

    const usage = parseAgyUsageResponse(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              { name: "Empty Group", buckets: null },
              {
                name: "Pipe | Group\nLine2",
                buckets: [
                  {
                    id: "b1",
                    name: "20h | Limit\nExtra",
                    window: "20h",
                    remaining_fraction: 0.75,
                    reset_time: "2026-12-05T22:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      }),
      "2026-12-05T16:00:00.000Z",
    );
    assert.equal(usage?.limits.windows.length, 1);
    const markdown = formatAgyUsageMarkdown(usage?.groups ?? []);
    assert.include(markdown, "| Pipe \\| Group Line2 | 20h \\| Limit Extra | 75% |");
  });

  it("matches CLI-answered commands including aliases and respects inline handoff context", () => {
    const names = buildAgyCliCommandNames();
    assert.deepEqual(matchAgyCliCommand("/usage", names), {
      name: "usage",
      commandText: "/usage",
    });
    assert.deepEqual(matchAgyCliCommand("  /QUOTA  ", names), {
      name: "quota",
      commandText: "/QUOTA",
    });
    assert.deepEqual(matchAgyCliCommand("/plugin list", names), {
      name: "plugin",
      commandText: "/plugin list",
    });
    assert.isUndefined(matchAgyCliCommand("/compact focus on tests", names));
    assert.isUndefined(matchAgyCliCommand("check /usage later", names));

    const handoff = "Earlier: /usage\n\nUser message:\n";
    assert.isUndefined(matchAgyCliCommand(`${handoff}hello`, names, handoff.length));
    assert.deepEqual(matchAgyCliCommand(`${handoff}/credits`, names, handoff.length), {
      name: "credits",
      commandText: "/credits",
    });
  });

  it("builds one-shot print command args with optional model and effort", () => {
    assert.deepEqual(
      agyPrintCommandArgs("/effort", { outputFormat: "text", model: "opus-5.5", effort: "high" }),
      ["--print", "/effort", "--output-format", "text", "--model", "opus-5.5", "--effort", "high"],
    );
    assert.deepEqual(agyPrintCommandArgs("/usage", { outputFormat: "json" }), [
      "--print",
      "/usage",
      "--output-format",
      "json",
    ]);
  });
});

describe("agy usage limits", () => {
  it("parses window durations", () => {
    assert.equal(parseAgyWindowDurationMins("45m"), 45);
    assert.equal(parseAgyWindowDurationMins("1h30m"), 90);
    assert.equal(parseAgyWindowDurationMins("5h"), 300);
    assert.equal(parseAgyWindowDurationMins("20h"), 1200);
    assert.equal(parseAgyWindowDurationMins("7d"), 10080);
    assert.equal(parseAgyWindowDurationMins("1w"), 10080);
    assert.isUndefined(parseAgyWindowDurationMins("0h"));
    assert.isUndefined(parseAgyWindowDurationMins("invalid"));
  });

  it.effect("parses usage JSON into ServerProviderUsageLimits and formats Markdown", () =>
    Effect.gen(function* () {
      const checkedAt = "2026-12-05T16:00:00.000Z";
      const parsed = parseAgyUsageResponse(yield* readFixture("usage.json"), checkedAt);
      assert.isDefined(parsed);
      assert.equal(parsed?.limits.checkedAt, checkedAt);
      assert.deepEqual(parsed?.limits.windows, [
        {
          id: "3p-5h",
          kind: "session",
          label: "Third-Party Models (5h)",
          usedPercent: 20,
          resetsAt: "2026-12-05T20:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "gemini-pro-20h",
          kind: "session",
          label: "Gemini Pro",
          usedPercent: 6,
          resetsAt: "2026-12-05T22:18:12.000Z",
          windowDurationMins: 1200,
        },
        {
          id: "3p-7d",
          kind: "weekly",
          label: "Third-Party Models (7d)",
          usedPercent: 50,
          resetsAt: "2026-12-10T00:00:00.000Z",
          windowDurationMins: 10080,
        },
      ]);
      const markdown = formatAgyUsageMarkdown(parsed?.groups ?? []);
      assert.include(markdown, "| Gemini Pro | Twenty Hour Limit Remaining | 94% |");
      assert.include(markdown, "| Third-Party Models | Weekly Limit Remaining | 50% |");
      assert.equal(formatAgyUsageMarkdown([]), "No quota usage reported.");
    }),
  );

  it("returns undefined for non-JSON or non-usage command output", () => {
    assert.isUndefined(parseAgyUsageResponse("not json", "2026-12-05T16:00:00.000Z"));
    assert.isUndefined(
      parseAgyUsageResponse(
        JSON.stringify({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } }),
        "2026-12-05T16:00:00.000Z",
      ),
    );
  });

  it("maps group modelIds from agy models output and deduplicates bucket ids", () => {
    const modelNameToSlug = parseAgyModelNameMap(
      ["auto\tGemini Pro Next", "opus-5.5-high\tClaude Opus 5.5 (High)"].join("\n"),
    );
    const parsed = parseAgyUsageResponse(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Third-Party",
                description: "Models within this group: Claude Opus 5.5 (High), Missing Model",
                buckets: [
                  { id: "shared", window: "5h", remaining_fraction: 0.75 },
                  { id: "shared", window: "7d", remaining_fraction: 0.5 },
                ],
              },
              {
                name: "Renamed Group",
                description: "Applies to: Gemini Pro Next",
                buckets: [{ id: "renamed", window: "20h", remaining_fraction: 0.9 }],
              },
            ],
          },
        },
      }),
      "2026-12-05T16:00:00.000Z",
      { modelNameToSlug },
    );
    assert.isDefined(parsed);
    const byId = new Map(parsed.limits.windows.map((window) => [window.id, window]));
    assert.deepEqual(byId.get("shared")?.modelIds, ["opus-5.5"]);
    assert.deepEqual(byId.get("shared-2")?.modelIds, ["opus-5.5"]);
    assert.deepEqual(byId.get("renamed")?.modelIds, []);
  });
});
