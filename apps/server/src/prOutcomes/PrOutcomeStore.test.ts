import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { PrOutcomeEvent } from "@t3tools/contracts/prOutcomes";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PrOutcomeStore from "./PrOutcomeStore.ts";

const event = (ts: string, pr_key: string): PrOutcomeEvent => ({
  type: "pr_outcome",
  ts,
  repo: "demo",
  pr_key,
  event: "opened",
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* Layer.build(
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pr-outcomes-test-" })),
  );
  const { stateDir } = Context.get(config, ServerConfig.ServerConfig);
  const wtDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-outcomes-wt-" });
  const wtMetricsPath = path.join(wtDir, "metrics.jsonl");
  const open = Layer.build(PrOutcomeStore.layerFile({ wtMetricsPath })).pipe(
    Effect.map((context) => Context.get(context, PrOutcomeStore.PrOutcomeStore)),
    Effect.provide(config),
  );
  return { fs, wtMetricsPath, storePath: path.join(stateDir, "pr-outcomes.jsonl"), open };
});

it.layer(NodeServices.layer)("PrOutcomeStore.layerFile", (it) => {
  it.effect("reads appended events back in order, from a cutoff, skipping bad lines", () =>
    Effect.gen(function* () {
      const { fs, storePath, open } = yield* setup;
      const store = yield* open;
      assert.deepEqual(yield* store.readSince(undefined), []);
      yield* store.append(event("2026-12-01T00:00:00.000Z", "P1"));
      yield* fs.writeFileString(storePath, 'not json\n{"type":"nope"}\n', { flag: "a" });
      yield* store.append(event("2026-12-03T00:00:00.000Z", "P2"));
      yield* store.append(event("2026-12-02T00:00:00.000Z", "P3"));

      const keys = (events: ReadonlyArray<PrOutcomeEvent>) =>
        events.map((stored) => (stored.type === "pr_outcome" ? stored.pr_key : undefined));
      assert.deepEqual(keys(yield* store.readSince(undefined)), ["P1", "P2", "P3"]);
      assert.deepEqual(
        keys(yield* store.readSince(DateTime.makeUnsafe("2026-12-02T00:00:00.000Z"))),
        ["P2", "P3"],
      );
    }),
  );

  it.effect("keeps what decodes of a partly bad stored event", () =>
    Effect.gen(function* () {
      const { fs, storePath, open } = yield* setup;
      const store = yield* open;
      yield* store.readSince(undefined);
      const lines = [
        {
          type: "dispatch",
          ts: "2026-12-01T00:00:00Z",
          headroom: { "a:m": { left: 40, window: "5h" }, "b:m": null, "c:m": { left: null } },
        },
        {
          type: "review",
          reviewers: [{ lens: "correctness", fallback: null }, null, "bad"],
        },
        { type: "pr_outcome", event: "opened", ts: null, harness_fallbacks: ["pi", 3, null] },
      ];
      yield* fs.writeFileString(
        storePath,
        lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
      );

      const all = yield* store.readSince(undefined);
      assert.deepEqual(all, [
        {
          type: "dispatch",
          ts: "2026-12-01T00:00:00Z",
          headroom: { "a:m": { left: 40, window: "5h" }, "c:m": {} },
        },
        { type: "review", reviewers: [{ lens: "correctness" }] },
        { type: "pr_outcome", event: "opened", harness_fallbacks: ["pi"] },
      ]);
      assert.deepEqual(
        (yield* store.readSince(DateTime.makeUnsafe("2026-12-02T00:00:00.000Z"))).map(
          (stored) => stored.type,
        ),
        ["review", "pr_outcome"],
        "events without a ts are kept past a cutoff",
      );
    }),
  );

  it.effect("skips pr_outcome lines with missing, null, blank, or non-string event", () =>
    Effect.gen(function* () {
      const { fs, storePath, open } = yield* setup;
      const store = yield* open;
      yield* store.readSince(undefined);
      const lines = [
        { type: "pr_outcome", pr_key: "missing" },
        { type: "pr_outcome", pr_key: "null", event: null },
        { type: "pr_outcome", pr_key: "empty", event: "" },
        { type: "pr_outcome", pr_key: "blank", event: "   " },
        { type: "pr_outcome", pr_key: "number", event: 42 },
        { type: "pr_outcome", pr_key: "kept", event: "shots_done" },
      ];
      yield* fs.writeFileString(
        storePath,
        lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
      );

      assert.deepEqual(yield* store.readSince(undefined), [
        { type: "pr_outcome", pr_key: "kept", event: "shots_done" },
      ]);
    }),
  );

  it.effect("keeps every line when appends race", () =>
    Effect.gen(function* () {
      const { open } = yield* setup;
      const store = yield* open;
      yield* Effect.forEach(
        Array.from({ length: 50 }, (_, index) => event("2026-12-01T00:00:00.000Z", `P${index}`)),
        store.append,
        { concurrency: "unbounded" },
      );
      assert.lengthOf(yield* store.readSince(undefined), 50);
    }),
  );

  it.effect("copies wt's valid events once and never reads wt's file again", () =>
    Effect.gen(function* () {
      const { fs, wtMetricsPath, storePath, open } = yield* setup;
      const wtLine = (key: string) =>
        JSON.stringify({ ...event("2026-12-01T00:00:00Z", key), branch: "kept" });
      const wtFile = `${wtLine("W1")}\n{broken\n["array"]\n\n${wtLine("W2")}\n`;
      yield* fs.writeFileString(wtMetricsPath, wtFile);

      const store = yield* open;
      assert.isFalse(yield* fs.exists(storePath), "the copy waits for the store's first use");
      yield* store.append(event("2026-12-02T00:00:00.000Z", "P1"));
      assert.equal(
        (yield* fs.readFileString(storePath)).split("\n").slice(0, 2).join("\n"),
        `${wtLine("W1")}\n${wtLine("W2")}`,
      );

      yield* fs.writeFileString(wtMetricsPath, `${wtLine("W3")}\n`, { flag: "a" });
      const reopened = yield* open;
      const keys = (yield* reopened.readSince(undefined)).map((stored) =>
        stored.type === "pr_outcome" ? stored.pr_key : undefined,
      );
      assert.deepEqual(keys, ["W1", "W2", "P1"]);
      assert.equal(yield* fs.readFileString(wtMetricsPath), `${wtFile}${wtLine("W3")}\n`);
    }),
  );

  it.effect("fails the call and retries the copy later when wt's file cannot be read", () =>
    Effect.gen(function* () {
      const { fs, wtMetricsPath, storePath, open } = yield* setup;
      yield* fs.makeDirectory(wtMetricsPath);
      const store = yield* open;

      const failed = yield* Effect.flip(store.append(event("2026-12-02T00:00:00.000Z", "P1")));
      assert.equal(failed._tag, "PrOutcomeStoreError");
      assert.isFalse(yield* fs.exists(storePath), "a failed copy leaves no file behind");

      yield* fs.remove(wtMetricsPath);
      yield* fs.writeFileString(
        wtMetricsPath,
        `${JSON.stringify(event("2026-12-01T00:00:00Z", "W1"))}\n`,
      );
      yield* store.append(event("2026-12-02T00:00:00.000Z", "P1"));
      const keys = (yield* store.readSince(undefined)).map((stored) =>
        stored.type === "pr_outcome" ? stored.pr_key : undefined,
      );
      assert.deepEqual(keys, ["W1", "P1"]);
    }),
  );

  it.effect("starts an empty file when wt has none, so the import is not retried", () =>
    Effect.gen(function* () {
      const { fs, wtMetricsPath, storePath, open } = yield* setup;
      assert.deepEqual(yield* (yield* open).readSince(undefined), []);
      assert.equal(yield* fs.readFileString(storePath), "");

      yield* fs.writeFileString(
        wtMetricsPath,
        `${JSON.stringify(event("2026-12-01T00:00:00Z", "W1"))}\n`,
      );
      const reopened = yield* open;
      assert.deepEqual(yield* reopened.readSince(undefined), []);
    }),
  );
});
