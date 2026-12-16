import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PlaybookId = Schema.Literals(["implement"]);
export type PlaybookId = typeof PlaybookId.Type;

export const ServerPreparePlaybookInput = Schema.Struct({
  playbook: PlaybookId,
  /** The issue the run works, when it starts from one. */
  issueUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(/^https?:\/\/\S+$/i))),
});
export type ServerPreparePlaybookInput = typeof ServerPreparePlaybookInput.Type;

export const ServerPreparePlaybookResult = Schema.Struct({
  /** Composer text that links the playbook file. */
  prompt: Schema.String,
});
export type ServerPreparePlaybookResult = typeof ServerPreparePlaybookResult.Type;

export class ServerPreparePlaybookError extends Schema.TaggedError<ServerPreparePlaybookError>()(
  "ServerPreparePlaybookError",
  { playbook: PlaybookId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not write the ${this.playbook} playbook file.`;
  }
}
