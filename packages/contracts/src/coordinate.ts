import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import type { ServerSettings } from "./settings.ts";

export const MIN_COORDINATE_CONCURRENCY = 1;
export const MAX_COORDINATE_CONCURRENCY = 10;
const DEFAULT_COORDINATE_CONCURRENCY = 3;

export const MIN_COORDINATE_MAX_FIX_ROUNDS = 0;
export const MAX_COORDINATE_MAX_FIX_ROUNDS = 10;
const DEFAULT_COORDINATE_MAX_FIX_ROUNDS = 2;

const CoordinateConcurrency = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_COORDINATE_CONCURRENCY, maximum: MAX_COORDINATE_CONCURRENCY }),
);

const CoordinateMaxFixRounds = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_COORDINATE_MAX_FIX_ROUNDS,
    maximum: MAX_COORDINATE_MAX_FIX_ROUNDS,
  }),
);

const CoordinateSettingsFields = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  concurrency: CoordinateConcurrency.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATE_CONCURRENCY)),
  ),
  maxFixRounds: CoordinateMaxFixRounds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATE_MAX_FIX_ROUNDS)),
  ),
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decodeConcurrency = Schema.decodeUnknownOption(CoordinateConcurrency);
const decodeMaxFixRounds = Schema.decodeUnknownOption(CoordinateMaxFixRounds);

// Drops each bad key alone, so its default applies and a hand edit cannot reset every setting.
function keepValidCoordinateSettings(value: unknown): typeof CoordinateSettingsFields.Encoded {
  const record = isRecord(value) ? value : {};
  return {
    ...(typeof record.enabled === "boolean" ? { enabled: record.enabled } : {}),
    ...Option.match(decodeConcurrency(record.concurrency), {
      onNone: () => ({}),
      onSome: (concurrency) => ({ concurrency }),
    }),
    ...Option.match(decodeMaxFixRounds(record.maxFixRounds), {
      onNone: () => ({}),
      onSome: (maxFixRounds) => ({ maxFixRounds }),
    }),
  };
}

export const CoordinateSettings = Schema.Unknown.pipe(
  Schema.decodeTo(
    CoordinateSettingsFields,
    SchemaTransformation.transform<typeof CoordinateSettingsFields.Encoded, unknown>({
      decode: keepValidCoordinateSettings,
      encode: (value) => value,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed({})),
);
export type CoordinateSettings = typeof CoordinateSettings.Type;

export const CoordinateSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  concurrency: Schema.optionalKey(CoordinateConcurrency),
  maxFixRounds: Schema.optionalKey(CoordinateMaxFixRounds),
});
export type CoordinateSettingsPatch = typeof CoordinateSettingsPatch.Type;

/** Whether this server offers Coordinate in the composer: worktree workflow, workflows, and its own switch. */
export const coordinateAvailable = (
  settings: Pick<ServerSettings, "worktreeWorkflowEnabled" | "workflowsEnabled" | "coordinate">,
): boolean =>
  settings.worktreeWorkflowEnabled && settings.workflowsEnabled && settings.coordinate.enabled;
