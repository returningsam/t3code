import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelection } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const AgentRoutingRole = Schema.Literals([
  "implementer-medium",
  "implementer-high",
  "implementer-xhigh",
  "reviewer-core",
  "reviewer-risk",
  "reviewer-conventions",
  "shots",
  "question",
]);
export type AgentRoutingRole = typeof AgentRoutingRole.Type;

const AgentRoutingPoints = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

export const AgentRoutingCandidate = Schema.Struct({
  /** A driver kind such as `claudeAgent`, or one instance id. */
  provider: TrimmedNonEmptyString,
  /** A model slug, or `caller` for the caller's own model on its own instance. */
  model: TrimmedNonEmptyString,
  effort: Schema.optional(TrimmedNonEmptyString),
});
export type AgentRoutingCandidate = typeof AgentRoutingCandidate.Type;

export const AgentRoutingRolePolicy = Schema.Struct({
  /** Stay on the caller's instance while it has headroom; otherwise a strict preference order. */
  followCaller: Schema.Boolean,
  candidates: Schema.Array(AgentRoutingCandidate).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
});
export type AgentRoutingRolePolicy = typeof AgentRoutingRolePolicy.Type;

export const AgentRoutingFloors = Schema.Struct({
  hardFloorPercent: AgentRoutingPoints,
  stickyFloorPercent: AgentRoutingPoints,
  gapPoints: AgentRoutingPoints,
  tiePoints: AgentRoutingPoints,
});
export type AgentRoutingFloors = typeof AgentRoutingFloors.Type;

export const AGENT_ROUTING_FLOOR_KEYS = [
  "hardFloorPercent",
  "stickyFloorPercent",
  "gapPoints",
  "tiePoints",
] as const satisfies ReadonlyArray<keyof AgentRoutingFloors>;

export const AgentRoutingPolicy = Schema.Struct({
  floors: AgentRoutingFloors,
  roles: Schema.Record(AgentRoutingRole, AgentRoutingRolePolicy),
});
export type AgentRoutingPolicy = typeof AgentRoutingPolicy.Type;

// Defaults let the stored value stay sparse: saving strips keys that equal their default.
const override = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(Schema.withDecodingDefault(Effect.succeed(null)));

/** The user's overrides; null keeps the built-in default for that floor or role. */
const AgentRoutingOverrides = Schema.Struct({
  hardFloorPercent: override(AgentRoutingPoints),
  stickyFloorPercent: override(AgentRoutingPoints),
  gapPoints: override(AgentRoutingPoints),
  tiePoints: override(AgentRoutingPoints),
  roles: Schema.Record(AgentRoutingRole, override(AgentRoutingRolePolicy)).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});

const decodePoints = Schema.decodeUnknownOption(AgentRoutingPoints);
const decodeRolePolicy = Schema.decodeUnknownOption(AgentRoutingRolePolicy);
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function keepValidOverrides(value: unknown): typeof AgentRoutingOverrides.Encoded {
  const record = isRecord(value) ? value : {};
  const roles = isRecord(record.roles) ? record.roles : {};
  const points = (key: (typeof AGENT_ROUTING_FLOOR_KEYS)[number]) =>
    Option.getOrNull(decodePoints(record[key]));
  return {
    hardFloorPercent: points("hardFloorPercent"),
    stickyFloorPercent: points("stickyFloorPercent"),
    gapPoints: points("gapPoints"),
    tiePoints: points("tiePoints"),
    roles: Object.fromEntries(
      AgentRoutingRole.literals.map((role) => [
        role,
        Option.getOrNull(decodeRolePolicy(roles[role])),
      ]),
    ) as typeof AgentRoutingOverrides.Encoded.roles,
  };
}

/** Bad floors and roles decode to null alone, so a hand edit cannot reset all settings. */
export const AgentRoutingSettings = Schema.Unknown.pipe(
  Schema.decodeTo(
    AgentRoutingOverrides,
    SchemaTransformation.transform<typeof AgentRoutingOverrides.Encoded, unknown>({
      decode: keepValidOverrides,
      encode: (value) => value,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed({})),
);
export type AgentRoutingSettings = typeof AgentRoutingSettings.Type;

/** Each given key replaces its stored value; null restores the default. */
export const AgentRoutingSettingsPatch = Schema.Struct({
  hardFloorPercent: Schema.optionalKey(Schema.NullOr(AgentRoutingPoints)),
  stickyFloorPercent: Schema.optionalKey(Schema.NullOr(AgentRoutingPoints)),
  gapPoints: Schema.optionalKey(Schema.NullOr(AgentRoutingPoints)),
  tiePoints: Schema.optionalKey(Schema.NullOr(AgentRoutingPoints)),
  roles: Schema.optionalKey(
    Schema.Record(AgentRoutingRole, Schema.optionalKey(Schema.NullOr(AgentRoutingRolePolicy))),
  ),
});
export type AgentRoutingSettingsPatch = typeof AgentRoutingSettingsPatch.Type;

export const AgentRoutingReason = Schema.Literals([
  "default",
  "headroom_gap",
  "short_window_tie",
  "hard_floor",
  "pool_fallback",
  "no_usage_data",
  "explicit_target",
]);
export type AgentRoutingReason = typeof AgentRoutingReason.Type;

const AgentRoutingWindowKind = Schema.Literals(["session", "weekly", "monthly", "other"]);

export const AgentRoutingHeadroom = Schema.Struct({
  /** The chosen model's lowest usage window left; omitted when it reports none. */
  leftPercent: Schema.optional(NonNegativeInt),
  window: Schema.optional(AgentRoutingWindowKind),
  others: Schema.optional(
    Schema.Array(
      Schema.Struct({
        providerInstanceId: ProviderInstanceId,
        model: Schema.String,
        leftPercent: NonNegativeInt,
        window: Schema.optional(AgentRoutingWindowKind),
      }),
    ),
  ),
});
export type AgentRoutingHeadroom = typeof AgentRoutingHeadroom.Type;

const AgentRoutingFamily = Schema.Literals(["anthropic", "gemini", "openai"]);

export const AgentRoutingMixedReview = Schema.Struct({
  /** Zero-based slot index: 0 picks Family B, 1 picks Family A, 2 picks Family C, then highest headroom. */
  slot: NonNegativeInt.check(Schema.isLessThanOrEqualTo(19)),
  /** The implementer's model family (Family A); defaults to the caller's model family. */
  implementerFamily: Schema.optional(
    AgentRoutingFamily.annotate({
      description: "Implementer's model family (Family A); defaults to the caller's family.",
    }),
  ),
});
export type AgentRoutingMixedReview = typeof AgentRoutingMixedReview.Type;

export const AgentRoutingReport = Schema.Struct({
  role: AgentRoutingRole,
  reason: AgentRoutingReason,
  headroom: Schema.optional(AgentRoutingHeadroom),
  family: Schema.optional(Schema.String),
  /** True when more than one top-tier family is routable; false on single-family fallback. */
  mixed: Schema.optional(Schema.Boolean),
});
export type AgentRoutingReport = typeof AgentRoutingReport.Type;

export const AgentRoutingChoice = Schema.Union([
  Schema.Struct({
    ...AgentRoutingReport.fields,
    providerInstanceId: ProviderInstanceId,
    model: Schema.String,
    options: Schema.optional(Schema.Array(ProviderOptionSelection)),
  }),
  Schema.Struct({ role: AgentRoutingRole, error: Schema.String }),
]);
export type AgentRoutingChoice = typeof AgentRoutingChoice.Type;
