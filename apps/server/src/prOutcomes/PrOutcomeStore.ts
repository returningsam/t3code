// Agents' PR outcome events, one JSON object per line in `pr-outcomes.jsonl` in the state folder.
// A JSONL file instead of a SQLite table: a fork migration would collide with upstream's ids.
import { PrOutcomeEvent, PrOutcomeStoreError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export class PrOutcomeStore extends Context.Service<
  PrOutcomeStore,
  {
    readonly append: (event: PrOutcomeEvent) => Effect.Effect<void, PrOutcomeStoreError>;
    /**
     * Events recorded at or after `since` (every event when it is undefined), in the order they
     * were appended. Events without a `ts` that parses are kept, as wt keeps them.
     */
    readonly readSince: (
      since: DateTime.Utc | undefined,
    ) => Effect.Effect<ReadonlyArray<PrOutcomeEvent>, PrOutcomeStoreError>;
  }
>()("t3/prOutcomes/PrOutcomeStore") {}

const FILE_NAME = "pr-outcomes.jsonl";

const EventLine = Schema.fromJsonString(PrOutcomeEvent);
const decodeLine = Schema.decodeUnknownOption(EventLine);
const encodeLine = Schema.encodeEffect(EventLine);

const isBefore = (event: PrOutcomeEvent, since: DateTime.Utc | undefined) => {
  if (since === undefined || event.ts === undefined) return false;
  const at = Date.parse(event.ts);
  return !Number.isNaN(at) && at < DateTime.toEpochMillis(since);
};

/** Where `wt metrics log` writes, by the same rules wt uses to find it. */
const wtMetricsPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const expandHome = (dir: string) => dir.replace(/^~(?=$|\/)/, home);
  const stateDir = env.WT_STATE_DIR
    ? expandHome(env.WT_STATE_DIR)
    : path.join(expandHome(env.XDG_STATE_HOME || "~/.local/state"), "wt");
  return path.join(stateDir, "metrics.jsonl");
});

const readLines = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readFileString(filePath).pipe(
    Effect.map((contents) => contents.split("\n").filter((line) => line.trim().length > 0)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );

/**
 * The file store. On its first read or append, when there is no `pr-outcomes.jsonl` yet, it
 * copies the valid events from wt's `metrics.jsonl` into a new one (empty when wt has none) and
 * never reads wt's again. Not at startup, so the copy waits until the feature is used. A copy
 * that fails fails that call and creates no file, so the next call tries again.
 */
export const layerFile = (options?: {
  /** wt's metrics file to import from; defaults to where wt keeps it. */
  readonly wtMetricsPath?: string;
}) =>
  Layer.effect(
    PrOutcomeStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const filePath = path.join(config.stateDir, FILE_NAME);
      const writes = yield* Semaphore.make(1);
      const imported = yield* Ref.make(false);

      // Written whole by a rename, so a crash mid-copy leaves no file and the next call retries.
      const importWtHistory = Effect.gen(function* () {
        if (yield* fs.exists(filePath)) return;
        const source = options?.wtMetricsPath ?? (yield* wtMetricsPath);
        const lines = (yield* readLines(fs, source))
          .map((line) => line.trim())
          .filter((line) => Option.isSome(decodeLine(line)));
        yield* writeFileStringAtomically({
          filePath,
          contents: lines.map((line) => `${line}\n`).join(""),
        });
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

      // Callers hold `writes`, so an append can never create the file before the copy.
      const importIfNeeded = Effect.gen(function* () {
        if (yield* Ref.get(imported)) return;
        yield* importWtHistory;
        yield* Ref.set(imported, true);
      }).pipe(Effect.uninterruptible);

      const append = Effect.fn("PrOutcomeStore.append")(function* (event: PrOutcomeEvent) {
        yield* writes
          .withPermits(1)(
            Effect.gen(function* () {
              yield* importIfNeeded;
              const line = yield* encodeLine(event);
              yield* fs.makeDirectory(config.stateDir, { recursive: true });
              yield* fs.writeFileString(filePath, `${line}\n`, { flag: "a" });
            }),
          )
          .pipe(
            Effect.mapError((cause) => new PrOutcomeStoreError({ operation: "append", cause })),
          );
      });

      const readSince = Effect.fn("PrOutcomeStore.readSince")(function* (
        since: DateTime.Utc | undefined,
      ) {
        const lines = yield* writes
          .withPermits(1)(importIfNeeded)
          .pipe(
            Effect.andThen(readLines(fs, filePath)),
            Effect.mapError((cause) => new PrOutcomeStoreError({ operation: "read", cause })),
          );
        return lines.flatMap((line) => {
          const event = decodeLine(line);
          return Option.isSome(event) && !isBefore(event.value, since) ? [event.value] : [];
        });
      });

      return PrOutcomeStore.of({ append, readSince });
    }),
  );
