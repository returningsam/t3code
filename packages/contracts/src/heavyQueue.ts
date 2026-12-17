import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HeavyQueueJobSource = Schema.Literals(["t3-cli", "t3-mcp", "external"]);
export type HeavyQueueJobSource = typeof HeavyQueueJobSource.Type;

export const HeavyQueueHolder = Schema.Struct({
  id: Schema.NullOr(Schema.String),
  pid: Schema.NullOr(Schema.Int),
  who: Schema.String,
  command: Schema.NullOr(Schema.Array(Schema.String)),
  cwd: Schema.NullOr(Schema.String),
  repo: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  source: HeavyQueueJobSource,
  startedAt: Schema.NullOr(Schema.String),
  foreground: Schema.NullOr(Schema.Boolean),
});
export type HeavyQueueHolder = typeof HeavyQueueHolder.Type;

export const HeavyQueueWaiter = Schema.Struct({
  id: Schema.String,
  pid: Schema.Int,
  who: Schema.String,
  command: Schema.Array(Schema.String),
  cwd: Schema.String,
  repo: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  source: HeavyQueueJobSource,
  queuedAt: Schema.String,
});
export type HeavyQueueWaiter = typeof HeavyQueueWaiter.Type;

export const HeavyQueueStatusInput = Schema.Struct({});
export type HeavyQueueStatusInput = typeof HeavyQueueStatusInput.Type;

export const HeavyQueueStatus = Schema.Struct({
  available: Schema.Boolean,
  lockPath: Schema.String,
  locked: Schema.Boolean,
  holder: Schema.NullOr(HeavyQueueHolder),
  waiters: Schema.Array(HeavyQueueWaiter),
});
export type HeavyQueueStatus = typeof HeavyQueueStatus.Type;

export const HeavyQueueRunInput = Schema.Struct({
  command: Schema.Array(Schema.String)
    .check(Schema.isMinLength(1))
    .check(
      Schema.makeFilter(
        (argv) =>
          (argv[0] !== undefined && argv[0].trim().length > 0) ||
          "The command executable cannot be empty.",
      ),
    ),
  cwd: Schema.optional(TrimmedNonEmptyString),
  foreground: Schema.optional(Schema.Boolean),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(3_600_000)),
  ),
});
export type HeavyQueueRunInput = typeof HeavyQueueRunInput.Type;

export const HeavyQueueRunResult = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  waitedMs: NonNegativeInt,
  timedOut: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type HeavyQueueRunResult = typeof HeavyQueueRunResult.Type;

export class HeavyQueueError extends Schema.TaggedError<HeavyQueueError>()("HeavyQueueError", {
  operation: Schema.Literals(["status", "run"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
