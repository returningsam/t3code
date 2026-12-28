import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PrOutcomeRecordInput } from "@t3tools/contracts/prOutcomes";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PrOutcomeStore from "./PrOutcomeStore.ts";
import * as PrOutcomes from "./PrOutcomes.ts";

it.layer(NodeServices.layer)("PrOutcomes", (it) => {
  it.effect("stays empty and leaves wt's history alone until the worktree workflow is on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* Layer.build(
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pr-outcomes-test-" })),
      );
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const wtDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-outcomes-wt-" });
      const wtMetricsPath = path.join(wtDir, "metrics.jsonl");
      const storePath = path.join(
        Context.get(config, ServerConfig.ServerConfig).stateDir,
        "pr-outcomes.jsonl",
      );
      yield* fs.writeFileString(
        wtMetricsPath,
        `${JSON.stringify({ type: "pr_outcome", ts: "2026-12-01T00:00:00Z", repo: "demo", pr_key: "W1", event: "opened" })}\n`,
      );
      const prOutcomes = Context.get(
        yield* Layer.build(
          PrOutcomes.layer.pipe(
            Layer.provide(PrOutcomeStore.layerFile({ wtMetricsPath })),
            Layer.provide(Layer.succeedContext(config)),
            Layer.provide(Layer.succeedContext(settingsContext)),
          ),
        ),
        PrOutcomes.PrOutcomes,
      );
      const recordOpened = prOutcomes.record({
        type: "pr_outcome",
        repo: "demo",
        pr_key: "P1",
        event: "opened",
      });

      const off = yield* prOutcomes.readReport({ days: 0, repo: "demo" });
      assert.deepEqual(off.repos, []);
      assert.deepEqual(off.counts, { dispatches: 0, reviews: 0, prOutcomes: 0 });
      const refused = yield* Effect.flip(recordOpened);
      assert.equal(refused._tag, "PrOutcomesOffError");
      assert.isFalse(yield* fs.exists(storePath), "nothing touches the store while off");

      yield* settings.updateSettings({ worktreeWorkflowEnabled: true });
      yield* recordOpened;
      const on = yield* prOutcomes.readReport({ days: 0 });
      assert.deepEqual(on.repos, ["demo"]);
      assert.equal(on.counts.prOutcomes, 2);
    }),
  );

  it("takes the nulls wt's logging template sends as absent, and caps what agents send", () => {
    const decode = Schema.decodeUnknownOption(PrOutcomeRecordInput);
    assert.deepEqual(
      decode({
        type: "review",
        repo: "demo",
        target: null,
        reviewers: [{ lens: "correctness", fallback: null, proposed: 2 }],
      }).pipe(Option.getOrUndefined),
      { type: "review", repo: "demo", reviewers: [{ lens: "correctness", proposed: 2 }] },
    );
    assert.isTrue(
      Option.isNone(decode({ type: "pr_outcome", event: "opened", pr_key: "k".repeat(201) })),
    );
    assert.isTrue(
      Option.isNone(
        decode({ type: "pr_outcome", event: "opened", harness_fallbacks: Array(17).fill("pi") }),
      ),
    );
    assert.isTrue(Option.isNone(decode({ type: "pr_outcome" })));
    assert.isTrue(
      Option.isNone(decode({ type: "dispatch", headroom: { ["k".repeat(201)]: { left: 1 } } })),
    );
  });

  it.effect("backfills windowed PR identity from prior events in readReport", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* Layer.build(
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pr-outcomes-test-" })),
      );
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      yield* settings.updateSettings({ worktreeWorkflowEnabled: true });
      const wtDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-outcomes-wt-" });
      const wtMetricsPath = path.join(wtDir, "metrics.jsonl");
      const storePath = path.join(
        Context.get(config, ServerConfig.ServerConfig).stateDir,
        "pr-outcomes.jsonl",
      );
      yield* TestClock.setTime(
        DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-10T00:00:00.000Z")),
      );
      const now = yield* DateTime.now;
      const oldTs = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(10)));
      const recentTs = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(1)));
      yield* fs.writeFileString(
        storePath,
        [
          {
            type: "pr_outcome",
            ts: oldTs,
            repo: "demo",
            pr_key: "P1",
            event: "opened",
            provider: "claudeAgent",
            model: "claude-opus-5-5",
            effort: "high",
          },
          { type: "dispatch", ts: oldTs, repo: "demo", chosen_provider: "claudeAgent" },
          { type: "pr_outcome", ts: recentTs, repo: "demo", pr_key: "P1", event: "merged" },
        ]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
      );
      const prOutcomes = Context.get(
        yield* Layer.build(
          PrOutcomes.layer.pipe(
            Layer.provide(PrOutcomeStore.layerFile({ wtMetricsPath })),
            Layer.provide(Layer.succeedContext(config)),
            Layer.provide(Layer.succeedContext(settingsContext)),
          ),
        ),
        PrOutcomes.PrOutcomes,
      );
      const report = yield* prOutcomes.readReport({ days: 7 });
      assert.deepEqual(report.counts, { dispatches: 0, reviews: 0, prOutcomes: 1 });
      assert.deepEqual(
        report.prQuality.map((row) => [row.provider, row.model, row.effort, row.prs, row.merged]),
        [["claudeAgent", "claude-opus-5-5", "high", 1, 1]],
      );
    }),
  );
});
