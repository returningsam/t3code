import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { parseAgyModelNameMap } from "./protocol.ts";
import {
  parseAgyUsageLimits,
  parseAgyWindowDurationMins,
  readAntigravityCliUsageLimits,
} from "./usageLimits.ts";

const checkedAt = "2026-12-05T16:40:00.000Z";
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
  const bytes = (value: string | undefined) =>
    value === undefined ? Stream.empty : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(999_999_997),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.exitCode ?? 0)),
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

describe("parseAgyWindowDurationMins", () => {
  it("parses single and composite duration strings into positive minutes", () => {
    assert.equal(parseAgyWindowDurationMins("20h"), 1200);
    assert.equal(parseAgyWindowDurationMins("5h"), 300);
    assert.equal(parseAgyWindowDurationMins("7d"), 10080);
    assert.equal(parseAgyWindowDurationMins("1w"), 10080);
    assert.equal(parseAgyWindowDurationMins("30d"), 43200);
    assert.equal(parseAgyWindowDurationMins("1h30m"), 90);
    assert.equal(parseAgyWindowDurationMins("45m"), 45);
  });

  it("returns undefined for missing, zero, or invalid durations", () => {
    assert.equal(parseAgyWindowDurationMins(undefined), undefined);
    assert.equal(parseAgyWindowDurationMins(""), undefined);
    assert.equal(parseAgyWindowDurationMins("0h"), undefined);
    assert.equal(parseAgyWindowDurationMins("-5h"), undefined);
    assert.equal(parseAgyWindowDurationMins("20hours"), undefined);
    assert.equal(parseAgyWindowDurationMins("invalid"), undefined);
  });
});

describe("parseAgyUsageLimits", () => {
  it.effect("maps the recorded agy usage fixture and resolves modelIds from agy models", () =>
    Effect.gen(function* () {
      const fixture = yield* readFixture("usage.json");
      const modelNameToSlug = parseAgyModelNameMap(
        [
          "auto\tGemini Pro Next",
          "gemini-pro-coordinator\tGemini Pro Orchestrator",
          "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
          "gemini-4-neon-high\tGemini 4 Neon (High)",
          "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
          "gemini-4-neon-low\tGemini 4 Neon (Low)",
          "opus-5.5-high\tClaude Opus 5.5 (High)",
        ].join("\n"),
      );

      const limits = parseAgyUsageLimits(`\n  ${fixture}\n`, checkedAt, { modelNameToSlug });
      assert.isDefined(limits);
      assert.equal(limits.checkedAt, checkedAt);
      assert.isUndefined(limits.unavailable);
      assert.equal(limits.windows.length, 4);

      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      const pro = byId.get("gemini-next-v2");
      assert.isDefined(pro);
      assert.equal(pro.label, "Gemini Pro Next");
      assert.equal(pro.kind, "session");
      assert.equal(pro.windowDurationMins, 1200);
      assert.equal(pro.resetsAt, "2026-12-06T11:57:26.000Z");
      assert.isBelow(Math.abs(pro.usedPercent - (1 - 0.989799976348877) * 100), 0.0001);
      assert.deepEqual(pro.modelIds, ["auto", "gemini-pro-coordinator"]);

      const teamfood = byId.get("gemini-google-teamfood-wtu-v2");
      assert.isDefined(teamfood);
      assert.deepEqual(teamfood.modelIds, ["gemini-4-neon"]);

      const thirdParty = byId.get("3p-wtu-daily");
      assert.isDefined(thirdParty);
      assert.equal(thirdParty.usedPercent, 0);
      assert.deepEqual(thirdParty.modelIds, ["opus-5.5"]);

      const flash = byId.get("gemini-flash-next");
      assert.isDefined(flash);
      assert.deepEqual(flash.modelIds, []);

      const unmapped = parseAgyUsageLimits(fixture, checkedAt);
      assert.isDefined(unmapped);
      assert.deepEqual(
        unmapped.windows.find((window) => window.id === "gemini-next-v2")?.modelIds,
        [],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("formats multi-bucket groups, derives window kinds, deduplicates ids, and skips invalid buckets", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Pro Pool",
              buckets: [
                {
                  id: "shared",
                  name: "Five Hour Limit",
                  window: "5h",
                  remaining_fraction: 0.25,
                  reset_time: "not-a-date",
                },
                {
                  id: "shared",
                  name: "Weekly Limit",
                  window: "1w",
                  remaining_fraction: -0.2,
                  reset_time: "2026-12-12T00:00:00Z",
                },
                {
                  id: "monthly-cap",
                  name: "Monthly Limit",
                  window: "30d",
                  remaining_fraction: 1.5,
                },
                {
                  id: "custom-window",
                  name: "Forty Day Limit",
                  window: "40d",
                  remaining_fraction: 0.5,
                },
                {
                  id: "missing-fraction",
                  name: "Ignored",
                  window: "20h",
                },
              ],
            },
            {
              name: "   ",
              buckets: [
                {
                  id: "fallback-label",
                  name: "Daily Limit",
                  remaining_fraction: 0.4,
                },
              ],
            },
          ],
        },
      },
    });

    const limits = parseAgyUsageLimits(stdout, checkedAt);
    assert.isDefined(limits);
    assert.deepEqual(
      limits.windows.map((window) => ({
        id: window.id,
        kind: window.kind,
        label: window.label,
        usedPercent: window.usedPercent,
        windowDurationMins: window.windowDurationMins,
        resetsAt: window.resetsAt,
      })),
      [
        {
          id: "shared",
          kind: "session",
          label: "Pro Pool · 5h",
          usedPercent: 75,
          windowDurationMins: 300,
          resetsAt: undefined,
        },
        {
          id: "shared-2",
          kind: "weekly",
          label: "Pro Pool · 1w",
          usedPercent: 100,
          windowDurationMins: 10080,
          resetsAt: "2026-12-12T00:00:00.000Z",
        },
        {
          id: "monthly-cap",
          kind: "monthly",
          label: "Pro Pool · 30d",
          usedPercent: 0,
          windowDurationMins: 43200,
          resetsAt: undefined,
        },
        {
          id: "custom-window",
          kind: "other",
          label: "Pro Pool · 40d",
          usedPercent: 50,
          windowDurationMins: 57600,
          resetsAt: undefined,
        },
        {
          id: "fallback-label",
          kind: "other",
          label: "Daily Limit",
          usedPercent: 60,
          windowDurationMins: undefined,
          resetsAt: undefined,
        },
      ],
    );
  });

  it("returns undefined for malformed JSON, empty groups, or non-SUCCESS responses", () => {
    assert.isUndefined(parseAgyUsageLimits("not json", checkedAt));
    assert.isUndefined(
      parseAgyUsageLimits(
        JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } }),
        checkedAt,
      ),
    );
    assert.isUndefined(
      parseAgyUsageLimits(
        JSON.stringify({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } }),
        checkedAt,
      ),
    );
    assert.isUndefined(
      parseAgyUsageLimits(
        JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }),
        checkedAt,
      ),
    );
    assert.isUndefined(
      parseAgyUsageLimits(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: { groups: [{ name: "Empty", buckets: [{ id: "no-fraction" }] }] },
          },
        }),
        checkedAt,
      ),
    );
  });

  it("scopes groups with unrecognized descriptions to an empty modelIds list", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Renamed Group",
              description: "Applies to: Gemini Pro Next",
              buckets: [{ id: "renamed", window: "20h", remaining_fraction: 0.5 }],
            },
          ],
        },
      },
    });
    const limits = parseAgyUsageLimits(stdout, checkedAt, {
      modelNameToSlug: new Map([["Gemini Pro Next", "auto"]]),
    });
    assert.isDefined(limits);
    assert.deepEqual(limits.windows[0]?.modelIds, []);
  });
});

describe("readAntigravityCliUsageLimits", () => {
  it.effect.each([
    'Error: unexpected argument "usage".\n',
    "Error: flags provided but not defined: -json\n",
  ])("returns bare unsupported when older agy rejects usage or --json (%s)", (stderr) =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeHandle({ stderr, exitCode: 2 })),
      );
      const limits = yield* readAntigravityCliUsageLimits("/fake/bin/agy", {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(limits.windows, []);
      assert.deepEqual(limits.unavailable, { reason: "unsupported" });
    }),
  );

  it.effect("returns probeFailed with sign-in message when agy reports signed out", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({ stderr: "Error: Please sign in to check usage.\n", exitCode: 1 }),
        ),
      );
      const limits = yield* readAntigravityCliUsageLimits("/fake/bin/agy", {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(limits.unavailable?.reason, "probeFailed");
      assert.include(limits.unavailable?.message ?? "", "Run `agy` in a terminal");
    }),
  );

  it.effect("returns probeFailed on spawn error or non-zero failure", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "spawn agy ENOENT",
          }),
        ),
      );
      const limits = yield* readAntigravityCliUsageLimits("/fake/bin/agy", {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(limits.unavailable?.reason, "probeFailed");
      assert.equal(limits.unavailable?.message, "Antigravity CLI could not read usage limits.");

      const nonZeroSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeHandle({ stderr: "Error: quota service unavailable\n", exitCode: 1 })),
      );
      const nonZero = yield* readAntigravityCliUsageLimits("/fake/bin/agy", {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, nonZeroSpawner),
      );
      assert.equal(nonZero.unavailable?.reason, "probeFailed");
      assert.equal(nonZero.unavailable?.message, "Antigravity CLI could not read usage limits.");
    }),
  );
});
