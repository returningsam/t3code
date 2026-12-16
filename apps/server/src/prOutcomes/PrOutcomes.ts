import type {
  PrOutcomeRecordInput,
  PrOutcomeRecordResult,
  PrOutcomeReport,
  PrOutcomeReportInput,
  PrOutcomeStoreError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PrOutcomeStore from "./PrOutcomeStore.ts";
import { buildPrOutcomeReport } from "./prOutcomeReport.ts";

export class PrOutcomes extends Context.Service<
  PrOutcomes,
  {
    /** Stores one event agents report, stamped with the time it arrived. */
    readonly record: (
      input: PrOutcomeRecordInput,
    ) => Effect.Effect<PrOutcomeRecordResult, PrOutcomeStoreError>;
    readonly readReport: (
      input: PrOutcomeReportInput,
    ) => Effect.Effect<PrOutcomeReport, PrOutcomeStoreError>;
  }
>()("t3/prOutcomes/PrOutcomes") {}

const make = Effect.gen(function* () {
  const store = yield* PrOutcomeStore.PrOutcomeStore;

  const record = Effect.fn("PrOutcomes.record")(function* (input: PrOutcomeRecordInput) {
    const ts = DateTime.formatIso(yield* DateTime.now);
    yield* store.append({ ...input, ts });
    return { ts };
  });

  const readReport = Effect.fn("PrOutcomes.readReport")(function* (input: PrOutcomeReportInput) {
    const since =
      input.days > 0
        ? DateTime.subtractDuration(yield* DateTime.now, Duration.days(input.days))
        : undefined;
    const events = yield* store.readSince(since);
    return buildPrOutcomeReport(events, { days: input.days, repo: input.repo });
  });

  return PrOutcomes.of({ record, readReport });
});

export const layer = Layer.effect(PrOutcomes, make);
