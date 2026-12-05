import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import { AGY_SIGNED_OUT_MESSAGE, isAgySignedOutOutput } from "./protocol.ts";

const USAGE_TIMEOUT_MS = 15_000;
const AGY_USAGE_PROBE_FAILED_MESSAGE = "Antigravity CLI could not read usage limits.";

const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const MIN_MONTHLY_MINUTES = 28 * MINUTES_PER_DAY;
const MAX_MONTHLY_MINUTES = 31 * MINUTES_PER_DAY;

const DURATION_UNIT_MINUTES: Record<string, number> = {
  w: MINUTES_PER_WEEK,
  d: MINUTES_PER_DAY,
  h: 60,
  m: 1,
};

const AgyUsageBucket = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(Schema.String)),
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
});

const AgyUsageGroup = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  buckets: Schema.optional(Schema.NullOr(Schema.Array(AgyUsageBucket))),
});

const AgyUsageResponse = Schema.Struct({
  status: Schema.optional(Schema.NullOr(Schema.String)),
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              groups: Schema.optional(Schema.NullOr(Schema.Array(AgyUsageGroup))),
            }),
          ),
        ),
      }),
    ),
  ),
});

const decodeAgyUsageResponse = Schema.decodeUnknownOption(Schema.fromJsonString(AgyUsageResponse));

const isUnsupportedAgyUsageOutput = (output: string): boolean =>
  /unknown (?:command|subcommand|flag|option)|unrecognized (?:command|subcommand|flag|option|arguments?)|unexpected argument|flag provided but not defined|no such command/i.test(
    output,
  );

export function parseAgyWindowDurationMins(value: string | null | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !/^(?:\d+\s*[wdhm]\s*)+$/i.test(trimmed)) {
    return undefined;
  }
  let total = 0;
  for (const match of trimmed.matchAll(/(\d+)\s*([wdhm])/gi)) {
    const amount = Number(match[1]);
    const multiplier = DURATION_UNIT_MINUTES[match[2]!.toLowerCase()];
    if (!Number.isSafeInteger(amount) || multiplier === undefined) {
      return undefined;
    }
    total += amount * multiplier;
  }
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

function deriveWindowKind(
  windowDurationMins: number | undefined,
): ServerProviderUsageWindow["kind"] {
  if (windowDurationMins === undefined) return "other";
  if (windowDurationMins <= MINUTES_PER_DAY) return "session";
  if (windowDurationMins === MINUTES_PER_WEEK) return "weekly";
  if (windowDurationMins >= MIN_MONTHLY_MINUTES && windowDurationMins <= MAX_MONTHLY_MINUTES) {
    return "monthly";
  }
  return "other";
}

function resolveGroupModelIds(
  description: string | null | undefined,
  exactMap: ReadonlyMap<string, string>,
  lowerMap: ReadonlyMap<string, string>,
): ReadonlyArray<string> | undefined {
  if (!description || exactMap.size === 0) return undefined;
  const match = /^Models within this group:\s*(.+)$/i.exec(description.trim());
  if (!match?.[1]) return undefined;
  const slugs = new Set<string>();
  for (const part of match[1].split(",")) {
    const name = part.trim();
    if (name.length === 0) continue;
    const slug = exactMap.get(name) ?? lowerMap.get(name.toLowerCase());
    if (slug) slugs.add(slug);
  }
  return slugs.size > 0 ? [...slugs] : undefined;
}

function uniqueWindowId(baseId: string, seenIds: Set<string>): string {
  if (!seenIds.has(baseId)) {
    seenIds.add(baseId);
    return baseId;
  }
  let suffix = 2;
  while (seenIds.has(`${baseId}-${suffix}`)) {
    suffix += 1;
  }
  const unique = `${baseId}-${suffix}`;
  seenIds.add(unique);
  return unique;
}

export function parseAgyUsageLimits(
  stdout: string,
  checkedAt: string,
  options?: { readonly modelNameToSlug?: ReadonlyMap<string, string> },
): ServerProviderUsageLimits | undefined {
  const decoded = decodeAgyUsageResponse(stdout.trim());
  if (Option.isNone(decoded)) return undefined;
  const response = decoded.value;
  if (response.status !== "SUCCESS" || response.command?.name !== "usage") {
    return undefined;
  }
  const groups = response.command.data?.groups;
  if (!groups) return undefined;

  const exactModelMap = options?.modelNameToSlug ?? new Map<string, string>();
  const lowerModelMap = new Map<string, string>();
  for (const [name, slug] of exactModelMap) {
    const lowered = name.toLowerCase();
    if (!lowerModelMap.has(lowered)) lowerModelMap.set(lowered, slug);
  }

  const seenIds = new Set<string>();
  const windows: ServerProviderUsageWindow[] = [];

  for (const [groupIndex, group] of groups.entries()) {
    const validBuckets = (group.buckets ?? []).filter(
      (
        bucket,
      ): bucket is typeof bucket & {
        readonly remaining_fraction: number;
      } =>
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction),
    );
    if (validBuckets.length === 0) continue;

    const groupName = group.name?.trim() ?? "";
    const modelIds = resolveGroupModelIds(group.description, exactModelMap, lowerModelMap);

    for (const [bucketIndex, bucket] of validBuckets.entries()) {
      const windowDurationMins = parseAgyWindowDurationMins(bucket.window);
      const kind = deriveWindowKind(windowDurationMins);
      const resetInput = bucket.reset_time?.trim();
      const resetDate = resetInput ? DateTime.make(resetInput) : Option.none();
      const resetsAt = Option.isSome(resetDate) ? DateTime.formatIso(resetDate.value) : undefined;

      const bucketSuffix = bucket.window?.trim() || bucket.name?.trim() || bucket.id?.trim() || "";
      const label =
        validBuckets.length === 1
          ? groupName ||
            bucket.name?.trim() ||
            bucket.window?.trim() ||
            bucket.id?.trim() ||
            "Usage"
          : groupName && bucketSuffix
            ? `${groupName} · ${bucketSuffix}`
            : groupName || bucketSuffix || "Usage";

      const baseId = bucket.id?.trim() || `group-${groupIndex}-bucket-${bucketIndex}`;
      const id = uniqueWindowId(baseId, seenIds);

      windows.push({
        id,
        kind,
        label,
        usedPercent: clampPercent((1 - bucket.remaining_fraction) * 100),
        ...(modelIds !== undefined ? { modelIds } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
      });
    }
  }

  return makeUsageLimits({ checkedAt, windows });
}

export const readAntigravityCliUsageLimits = Effect.fn("readAntigravityCliUsageLimits")(function* (
  command: string,
  environment: NodeJS.ProcessEnv,
  options?: { readonly modelNameToSlug?: ReadonlyMap<string, string> },
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const probeEnvironment = providerProbeEnvironment(environment);

  const result = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(command, ["usage", "--json"], {
      env: probeEnvironment,
    });
    return yield* spawnAndCollect(
      command,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: probeEnvironment,
        extendEnv: false,
        shell: spawnCommand.shell,
      }),
    );
  }).pipe(Effect.timeoutOption(USAGE_TIMEOUT_MS), Effect.result);

  if (Result.isFailure(result) || Option.isNone(result.success)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: AGY_USAGE_PROBE_FAILED_MESSAGE,
    });
  }

  const collected = result.success.value;
  const combinedOutput = `${collected.stdout}\n${collected.stderr}`;
  if (isAgySignedOutOutput(combinedOutput)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: AGY_SIGNED_OUT_MESSAGE,
    });
  }

  if (collected.code !== 0) {
    if (isUnsupportedAgyUsageOutput(combinedOutput)) {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: AGY_USAGE_PROBE_FAILED_MESSAGE,
    });
  }

  return (
    parseAgyUsageLimits(collected.stdout, checkedAt, options) ??
    makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: AGY_USAGE_PROBE_FAILED_MESSAGE,
    })
  );
});
