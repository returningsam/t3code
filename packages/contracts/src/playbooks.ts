import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { isNonBlank } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import type { ServerSettings } from "./settings.ts";

export const PlaybookId = Schema.Literals([
  "implement",
  "review",
  "screenshots",
  "coordinate",
  "clean",
]);
export type PlaybookId = typeof PlaybookId.Type;

export const MAX_PLAYBOOK_REVIEWERS = 5;
export const MAX_PLAYBOOK_INSTRUCTIONS_LENGTH = 50_000;

// The playbook file quotes it inside inline code, so no backticks, quotes, or newlines.
const PlaybookReviewerModel = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/@+=[\]-]*$/),
);

/** One independent review. Null for both routes it by `routingRole`; both set pins it. */
export const PlaybookReviewer = Schema.Union([
  Schema.Struct({ provider: Schema.Null, model: Schema.Null }),
  Schema.Struct({ provider: ProviderInstanceId, model: PlaybookReviewerModel }),
]);
export type PlaybookReviewer = typeof PlaybookReviewer.Type;

export const PlaybookReviewers = Schema.Array(PlaybookReviewer).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_PLAYBOOK_REVIEWERS),
);
export type PlaybookReviewers = typeof PlaybookReviewers.Type;

export const AUTOMATIC_PLAYBOOK_REVIEWER: PlaybookReviewer = { provider: null, model: null };
const DEFAULT_PLAYBOOK_REVIEWERS: PlaybookReviewers = [
  AUTOMATIC_PLAYBOOK_REVIEWER,
  AUTOMATIC_PLAYBOOK_REVIEWER,
  AUTOMATIC_PLAYBOOK_REVIEWER,
];

const PlaybookInstructions = Schema.String.check(
  isNonBlank,
  Schema.isMaxLength(MAX_PLAYBOOK_INSTRUCTIONS_LENGTH),
);

const PlaybookEntryFields = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Replaces the built-in playbook text; null uses it. */
  instructions: Schema.NullOr(PlaybookInstructions).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));

const PlaybookSettingsFields = Schema.Struct({
  reviewers: PlaybookReviewers.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PLAYBOOK_REVIEWERS)),
  ),
  implement: PlaybookEntryFields,
  review: PlaybookEntryFields,
  screenshots: PlaybookEntryFields,
  coordinate: PlaybookEntryFields,
  clean: PlaybookEntryFields,
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decodeReviewers = Schema.decodeUnknownOption(PlaybookReviewers);
const decodeInstructions = Schema.decodeUnknownOption(Schema.NullOr(PlaybookInstructions));

function keepValidPlaybookEntry(value: unknown): typeof PlaybookEntryFields.Encoded {
  const entry = isRecord(value) ? value : {};
  return {
    ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
    ...Option.match(decodeInstructions(entry.instructions), {
      onNone: () => ({}),
      onSome: (instructions) => ({ instructions }),
    }),
  };
}

// Drops each bad key alone, so its default applies and a hand edit cannot reset every setting.
function keepValidPlaybookSettings(value: unknown): typeof PlaybookSettingsFields.Encoded {
  const record = isRecord(value) ? value : {};
  return {
    ...Option.match(decodeReviewers(record.reviewers), {
      onNone: () => ({}),
      onSome: (reviewers) => ({ reviewers }),
    }),
    implement: keepValidPlaybookEntry(record.implement),
    review: keepValidPlaybookEntry(record.review),
    screenshots: keepValidPlaybookEntry(record.screenshots),
    coordinate: keepValidPlaybookEntry(record.coordinate),
    clean: keepValidPlaybookEntry(record.clean),
  };
}

export const PlaybookSettings = Schema.Unknown.pipe(
  Schema.decodeTo(
    PlaybookSettingsFields,
    SchemaTransformation.transform<typeof PlaybookSettingsFields.Encoded, unknown>({
      decode: keepValidPlaybookSettings,
      encode: (value) => value,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed({})),
);
export type PlaybookSettings = typeof PlaybookSettings.Type;

const PlaybookEntryPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  instructions: Schema.optionalKey(Schema.NullOr(PlaybookInstructions)),
});

/** Each given key replaces its stored value; null instructions restore the built-in text. */
export const PlaybookSettingsPatch = Schema.Struct({
  reviewers: Schema.optionalKey(PlaybookReviewers),
  implement: Schema.optionalKey(PlaybookEntryPatch),
  review: Schema.optionalKey(PlaybookEntryPatch),
  screenshots: Schema.optionalKey(PlaybookEntryPatch),
  coordinate: Schema.optionalKey(PlaybookEntryPatch),
  clean: Schema.optionalKey(PlaybookEntryPatch),
});
export type PlaybookSettingsPatch = typeof PlaybookSettingsPatch.Type;

/** Whether this server lets a thread start a playbook: the Labs worktree workflow and its own switch. */
export const playbookAvailable = (settings: ServerSettings, playbook: PlaybookId): boolean =>
  settings.worktreeWorkflowEnabled && settings.playbooks[playbook].enabled;

export const ServerPreparePlaybookInput = Schema.Struct({
  playbook: PlaybookId,
});
export type ServerPreparePlaybookInput = typeof ServerPreparePlaybookInput.Type;

export const ServerPreparePlaybookResult = Schema.Struct({
  /** Composer text that links the playbook file. */
  prompt: Schema.String,
});
export type ServerPreparePlaybookResult = typeof ServerPreparePlaybookResult.Type;

export const PLAYBOOK_NAMES: Record<PlaybookId, string> = {
  implement: "Implement",
  review: "Review",
  screenshots: "Screenshots",
  coordinate: "Coordinate",
  clean: "Clean",
};

export class ServerPreparePlaybookError extends Schema.TaggedError<ServerPreparePlaybookError>()(
  "ServerPreparePlaybookError",
  {
    playbook: PlaybookId,
    reason: Schema.Literals(["disabled", "failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const name = PLAYBOOK_NAMES[this.playbook];
    return this.reason === "disabled"
      ? `${name} is turned off in this machine's settings.`
      : `Could not write the ${name} playbook file.`;
  }
}
