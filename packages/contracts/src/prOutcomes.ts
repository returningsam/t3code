import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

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

type InputFieldSchema<S extends Schema.Top> = Schema.decodeTo<
  Schema.optionalKey<Schema.toType<S>>,
  Schema.optionalKey<Schema.NullOr<S>>
>;

interface InputField extends Struct.Lambda {
  <S extends Schema.Top>(self: S): InputFieldSchema<S>;
  readonly "~lambda.out": this["~lambda.in"] extends Schema.Top
    ? InputFieldSchema<this["~lambda.in"]>
    : never;
}

/** An optional tool input that also takes `null`, as wt's logging template sends; null is absent. */
const inputField = Struct.lambda<InputField>((schema) =>
  Schema.optionalKey(Schema.NullOr(schema)).pipe(
    Schema.decodeTo(
      Schema.optionalKey(Schema.toType(schema)),
      SchemaTransformation.transformOptional({
        decode: Option.filter((value) => value !== null),
        encode: (value) => value,
      }),
    ),
  ),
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

// Caps for what agents send. Stored events have none, so every old wt line still decodes.
const Name = Schema.String.check(Schema.isMaxLength(200));
const Names = Schema.Array(Name).check(Schema.isMaxLength(16));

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

const dispatchInputFields = {
  repo: Name,
  pr_key: Name,
  pr_thread_id: Name,
  coordinator_provider: Name,
  chosen_provider: Name,
  chosen_model: Name,
  effort: Name,
  routing_reason: Schema.String.check(Schema.isMaxLength(500)),
  headroom: Schema.Record(
    Schema.String,
    Schema.Struct(Struct.map({ left: Schema.Finite, window: Name }, inputField)),
  )
    .annotate({
      description: 'Quota left per "provider:model", as {"left": percent, "window": kind}.',
    })
    .check(
      Schema.isMaxProperties(32),
      Schema.makeFilter((entries) => Object.keys(entries).every((key) => key.length <= 200), {
        expected: "keys of at most 200 characters",
      }),
    ),
};

const reviewerCounts = {
  proposed: NonNegativeInt,
  blocking: NonNegativeInt,
  worth_fixing: NonNegativeInt,
  rejected: NonNegativeInt,
  nits: NonNegativeInt,
  unique_confirmed: NonNegativeInt.annotate({
    description: "Confirmed findings no other reviewer found.",
  }),
};

const reviewerFields = {
  lens: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  family: Schema.String,
  effort: Schema.String,
  ...reviewerCounts,
  fallback: Schema.String,
};

const reviewerInputFields = {
  lens: Name,
  provider: Name,
  model: Name,
  family: Name,
  effort: Name,
  ...reviewerCounts,
  fallback: Name,
};

const reviewCounts = {
  diff_lines: NonNegativeInt,
  reviewer_count: NonNegativeInt,
  mixed: Schema.Boolean,
  total_confirmed: NonNegativeInt,
};

const reviewFields = {
  repo: Schema.String,
  target: Schema.String,
  implementer_family: Schema.String,
  ...reviewCounts,
};

const reviewInputFields = {
  repo: Name,
  target: Name,
  implementer_family: Name,
  ...reviewCounts,
  reviewers: Schema.Array(Schema.Struct(Struct.map(reviewerInputFields, inputField))).check(
    Schema.isMaxLength(16),
  ),
};

const pullRequestCounts = {
  fix_rounds: NonNegativeInt,
  review_blocking_applied: NonNegativeInt,
  review_worth_fixing_applied: NonNegativeInt,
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
  ...pullRequestCounts,
};

const pullRequestInputFields = {
  repo: Name,
  pr_key: Name,
  pr_thread_id: Name,
  pr_url: Schema.String.check(Schema.isMaxLength(2048)),
  provider: Name,
  model: Name,
  implementer_model: Name,
  effort: Name,
  ...pullRequestCounts,
  harness_fallbacks: Names,
};

/** What `record_pr_outcome` takes: one event, picked by `type`. The server stamps `ts`. */
export const PrOutcomeRecordInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("dispatch"),
    ...Struct.map(dispatchInputFields, inputField),
  }),
  Schema.Struct({
    type: Schema.Literal("review"),
    ...Struct.map(reviewInputFields, inputField),
  }),
  Schema.Struct({
    type: Schema.Literal("pr_outcome"),
    event: PrOutcomeEventKind,
    ...Struct.map(pullRequestInputFields, inputField),
  }),
]);
export type PrOutcomeRecordInput = typeof PrOutcomeRecordInput.Type;

export const PrOutcomeRecordResult = Schema.Struct({ ts: IsoDateTime });
export type PrOutcomeRecordResult = typeof PrOutcomeRecordResult.Type;

const StoredHeadroomEntry = Schema.Union([
  Schema.Struct(Struct.map({ left: Schema.Finite, window: Schema.String }, lenientField)),
  Schema.Finite,
]);
type StoredHeadroomEntry = typeof StoredHeadroomEntry.Type;
const decodeHeadroomEntry = Schema.decodeUnknownOption(StoredHeadroomEntry);

/** Keeps the entries that decode, so one bad provider's entry does not drop the rest. */
const StoredHeadroom = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.toType(StoredHeadroomEntry)),
    SchemaTransformation.transform({
      decode: (entries) => {
        const kept: Record<string, StoredHeadroomEntry> = {};
        for (const [key, entry] of Object.entries(entries)) {
          const decoded = decodeHeadroomEntry(entry);
          if (Option.isSome(decoded)) kept[key] = decoded.value;
        }
        return kept;
      },
      encode: (entries) => entries,
    }),
  ),
);

const PrOutcomeReviewer = Schema.Struct(Struct.map(reviewerFields, lenientField));

/**
 * A stored event. Decoding skips unknown keys, requires a non-blank `event` on `pr_outcome` while
 * keeping unknown values, drops only the bad elements of a list, and keeps an event without a
 * readable `ts`.
 */
export const PrOutcomeEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("dispatch"),
    ...Struct.map({ ts: IsoDateTime, ...dispatchFields, headroom: StoredHeadroom }, lenientField),
  }),
  Schema.Struct({
    type: Schema.Literal("review"),
    ...Struct.map(
      { ts: IsoDateTime, ...reviewFields, reviewers: ForwardCompatibleArray(PrOutcomeReviewer) },
      lenientField,
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("pr_outcome"),
    event: TrimmedNonEmptyString,
    ...Struct.map(
      {
        ts: IsoDateTime,
        ...pullRequestFields,
        harness_fallbacks: ForwardCompatibleArray(Schema.String),
      },
      lenientField,
    ),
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
  effort: Schema.optionalKey(Schema.String),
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

export const PrOutcomeStatusCounts = Schema.Struct({
  merged: NonNegativeInt,
  open: NonNegativeInt,
  stopped: NonNegativeInt,
  dropped: NonNegativeInt,
});
export type PrOutcomeStatusCounts = typeof PrOutcomeStatusCounts.Type;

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
  /** Mutually exclusive status per windowed PR, precedence merged, dropped, stopped, open. */
  statusCounts: Schema.optionalKey(PrOutcomeStatusCounts),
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
