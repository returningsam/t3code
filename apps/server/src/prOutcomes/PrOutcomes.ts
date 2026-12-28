import type {
  PrOutcomeEvent,
  PrOutcomeRecordInput,
  PrOutcomeRecordResult,
  PrOutcomeReport,
  PrOutcomeReportInput,
  PrOutcomeStoreError,
} from "@t3tools/contracts/prOutcomes";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as PrOutcomeStore from "./PrOutcomeStore.ts";
import { buildPrOutcomeReport } from "./prOutcomeReport.ts";

const isBefore = (event: PrOutcomeEvent, cutoffMs: number) => {
  if (event.ts === undefined) return false;
  const at = Date.parse(event.ts);
  return !Number.isNaN(at) && at < cutoffMs;
};

export class PrOutcomesOffError extends Schema.TaggedError<PrOutcomesOffError>()(
  "PrOutcomesOffError",
  {},
) {
  override get message(): string {
    return "PR outcomes are off. Turn on Settings → Labs → Worktree workflow to record them.";
  }
}

export class PrOutcomes extends Context.Service<
  PrOutcomes,
  {
    /** Stores one event agents report, stamped with the time it arrived. */
    readonly record: (
      input: PrOutcomeRecordInput,
    ) => Effect.Effect<PrOutcomeRecordResult, PrOutcomeStoreError | PrOutcomesOffError>;
    /** Empty while the Labs worktree workflow is off. */
    readonly readReport: (
      input: PrOutcomeReportInput,
    ) => Effect.Effect<PrOutcomeReport, PrOutcomeStoreError>;
  }
>()("t3/prOutcomes/PrOutcomes") {}

const make = Effect.gen(function* () {
  const store = yield* PrOutcomeStore.PrOutcomeStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // Read per call, and checked before the store so its one-time wt import waits until it is on.
  const enabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.worktreeWorkflowEnabled),
    Effect.orElseSucceed(() => false),
  );

  const record = Effect.fn("PrOutcomes.record")(function* (input: PrOutcomeRecordInput) {
    if (!(yield* enabled)) return yield* new PrOutcomesOffError();
    const ts = DateTime.formatIso(yield* DateTime.now);
    yield* store.append({ ...input, ts });
    return { ts };
  });

  const readReport = Effect.fn("PrOutcomes.readReport")(function* (input: PrOutcomeReportInput) {
    if (!(yield* enabled)) return buildPrOutcomeReport([], { days: input.days, repo: undefined });
    const since =
      input.days > 0
        ? DateTime.subtractDuration(yield* DateTime.now, Duration.days(input.days))
        : undefined;
    if (since === undefined) {
      const events = yield* store.readSince(undefined);
      return buildPrOutcomeReport(events, { days: input.days, repo: input.repo });
    }
    const allEvents = yield* store.readSince(undefined);
    const cutoffMs = DateTime.toEpochMillis(since);
    const windowEvents: PrOutcomeEvent[] = [];
    const priorOutcomes: Extract<PrOutcomeEvent, { readonly type: "pr_outcome" }>[] = [];
    for (const event of allEvents) {
      if (isBefore(event, cutoffMs)) {
        if (event.type === "pr_outcome") priorOutcomes.push(event);
      } else {
        windowEvents.push(event);
      }
    }
    return buildPrOutcomeReport(windowEvents, {
      days: input.days,
      repo: input.repo,
      priorOutcomes,
    });
  });

  return PrOutcomes.of({ record, readReport });
});

export const layer = Layer.effect(PrOutcomes, make);
