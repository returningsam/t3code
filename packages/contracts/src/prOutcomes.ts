import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

interface LenientField extends Struct.Lambda {
  <S extends Schema.Top>(
    self: S,
  ): Schema.optionalKey<Schema.middlewareDecoding<S, S["DecodingServices"]>>;
  readonly "~lambda.out": this["~lambda.in"] extends Schema.Top
    ? Schema.optionalKey<
        Schema.middlewareDecoding<this["~lambda.in"], this["~lambda.in"]["DecodingServices"]>
      >
    : never;
}

/** A missing, null, or mistyped stored field decodes as absent, so it never drops its event. */
const lenientField = Struct.lambda<LenientField>((schema) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone))),
);

export const PrOutcomeEventKind = Schema.Literals([
  "opened",
  "fix_round",
  "rate_limited",
  "stopped",
  "merged",
  "dropped",
]);
export type PrOutcomeEventKind = typeof PrOutcomeEventKind.Type;

const HeadroomEntry = Schema.Struct({
  left: Schema.optionalKey(Schema.Finite),
  window: Schema.optionalKey(Schema.String),
});

const dispatchFields = {
  repo: Schema.String,
  pr_key: Schema.String,
  pr_thread_id: Schema.String,
  coordinator_provider: Schema.String,
  chosen_provider: Schema.String,
  chosen_model: Schema.String,
  effort: Schema.String,
  routing_reason: Schema.String,
};

const reviewerFields = {
  lens: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  family: Schema.String,
  effort: Schema.String,
  proposed: NonNegativeInt,
  blocking: NonNegativeInt,
  worth_fixing: NonNegativeInt,
  rejected: NonNegativeInt,
  nits: NonNegativeInt,
  unique_confirmed: NonNegativeInt.annotate({
    description: "Confirmed findings no other reviewer found.",
  }),
  fallback: Schema.String,
};

const reviewFields = {
  repo: Schema.String,
  target: Schema.String,
  diff_lines: NonNegativeInt,
  implementer_family: Schema.String,
  reviewer_count: NonNegativeInt,
  mixed: Schema.Boolean,
  total_confirmed: NonNegativeInt,
};

const pullRequestFields = {
  repo: Schema.String,
  pr_key: Schema.String,
  pr_thread_id: Schema.String,
  pr_url: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  implementer_model: Schema.String,
  effort: Schema.String,
  fix_rounds: NonNegativeInt,
  review_blocking_applied: NonNegativeInt,
  review_worth_fixing_applied: NonNegativeInt,
  harness_fallbacks: Schema.Array(Schema.String),
};

const PrOutcomeReviewerInput = Schema.Struct(Struct.map(reviewerFields, Schema.optionalKey));

/** What `record_pr_outcome` takes: one event, picked by `type`. The server stamps `ts`. */
export const PrOutcomeRecordInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("dispatch"),
    ...Struct.map(dispatchFields, Schema.optionalKey),
    headroom: Schema.optionalKey(
      Schema.Record(Schema.String, HeadroomEntry).annotate({
        description: 'Quota left per "provider:model", as {"left": percent, "window": kind}.',
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("review"),
    ...Struct.map(reviewFields, Schema.optionalKey),
    reviewers: Schema.optionalKey(Schema.Array(PrOutcomeReviewerInput)),
  }),
  Schema.Struct({
    type: Schema.Literal("pr_outcome"),
    ...Struct.map(pullRequestFields, Schema.optionalKey),
    event: Schema.optionalKey(PrOutcomeEventKind),
  }),
]);
export type PrOutcomeRecordInput = typeof PrOutcomeRecordInput.Type;

export const PrOutcomeRecordResult = Schema.Struct({ ts: IsoDateTime });
export type PrOutcomeRecordResult = typeof PrOutcomeRecordResult.Type;

const PrOutcomeReviewer = Schema.Struct(Struct.map(reviewerFields, lenientField));

/** A stored event. Decoding skips unknown keys and keeps unknown `event` values. */
export const PrOutcomeEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("dispatch"),
    ts: IsoDateTime,
    ...Struct.map(
      {
        ...dispatchFields,
        headroom: Schema.Record(Schema.String, Schema.Union([HeadroomEntry, Schema.Finite])),
      },
      lenientField,
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("review"),
    ts: IsoDateTime,
    ...Struct.map({ ...reviewFields, reviewers: Schema.Array(PrOutcomeReviewer) }, lenientField),
  }),
  Schema.Struct({
    type: Schema.Literal("pr_outcome"),
    ts: IsoDateTime,
    ...Struct.map({ ...pullRequestFields, event: Schema.String }, lenientField),
  }),
]);
export type PrOutcomeEvent = typeof PrOutcomeEvent.Type;

export const PrOutcomeReportInput = Schema.Struct({
  /** 0 reads every event. */
  days: NonNegativeInt,
  repo: Schema.optionalKey(Schema.String),
});
export type PrOutcomeReportInput = typeof PrOutcomeReportInput.Type;

const Percent = Schema.NullOr(Schema.Number);

export const PrOutcomeRoutingRow = Schema.Struct({
  provider: Schema.String,
  reason: Schema.String,
  dispatches: NonNegativeInt,
  /** Mean quota left for the chosen provider at dispatch, in percent. */
  avgHeadroomLeft: Percent,
});
export type PrOutcomeRoutingRow = typeof PrOutcomeRoutingRow.Type;

export const PrOutcomeQualityRow = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  prs: NonNegativeInt,
  opened: NonNegativeInt,
  merged: NonNegativeInt,
  stopped: NonNegativeInt,
  dropped: NonNegativeInt,
  rateLimited: NonNegativeInt,
  avgFixRounds: Schema.Number,
});
export type PrOutcomeQualityRow = typeof PrOutcomeQualityRow.Type;

export const PrOutcomeReviewRow = Schema.Struct({
  family: Schema.String,
  model: Schema.String,
  lens: Schema.String,
  runs: NonNegativeInt,
  proposed: NonNegativeInt,
  blocking: NonNegativeInt,
  worthFixing: NonNegativeInt,
  rejected: NonNegativeInt,
  nits: NonNegativeInt,
  uniqueConfirmed: NonNegativeInt,
  /** Confirmed over confirmed plus rejected, in percent. */
  precision: Percent,
});
export type PrOutcomeReviewRow = typeof PrOutcomeReviewRow.Type;

const NamedCount = Schema.Struct({ name: Schema.String, count: NonNegativeInt });

export const PrOutcomeReport = Schema.Struct({
  days: NonNegativeInt,
  repo: Schema.NullOr(Schema.String),
  /** Every repo with an event in the window, whatever `repo` filters to. */
  repos: Schema.Array(Schema.String),
  counts: Schema.Struct({
    dispatches: NonNegativeInt,
    reviews: NonNegativeInt,
    prOutcomes: NonNegativeInt,
  }),
  routing: Schema.Array(PrOutcomeRoutingRow),
  rateLimitsByProvider: Schema.Array(NamedCount),
  prQuality: Schema.Array(PrOutcomeQualityRow),
  reviews: Schema.Array(PrOutcomeReviewRow),
  /** Mixed-family reviews with three reviewers: catches only a non-implementer family made. */
  mixedThreeReviewer: Schema.Struct({
    confirmed: NonNegativeInt,
    nonImplementerUnique: NonNegativeInt,
    share: Percent,
  }),
  piLocal: Schema.Struct({
    runs: NonNegativeInt,
    fallbacks: NonNegativeInt,
    share: Percent,
  }),
  harnessFallbacks: Schema.Array(NamedCount),
});
export type PrOutcomeReport = typeof PrOutcomeReport.Type;

export class PrOutcomeStoreError extends Schema.TaggedError<PrOutcomeStoreError>()(
  "PrOutcomeStoreError",
  {
    operation: Schema.Literals(["append", "read"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.operation === "append"
      ? "Could not record the PR outcome event."
      : "Could not read PR outcome events.";
  }
}
