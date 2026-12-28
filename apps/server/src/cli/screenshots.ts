import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { attachScreenshotsToPr, type GhRunner } from "../screenshots/attach.ts";
import { readScreensFile } from "../screenshots/config.ts";
import { runPixelDiff } from "../screenshots/pixelDiff.ts";
import {
  runScreenshotsCapture,
  runScreenshotsDown,
  runScreenshotsSetup,
  type ScreenshotsRunnerCaptureOptions,
} from "../screenshots/runner.ts";
import { baseDirFlag } from "./config.ts";
import {
  requireWorktreeWorkflowEnabledOffline,
  WorktreeWorkflowOffError,
} from "./worktreeWorkflowGate.ts";

export class ScreenshotsCliError extends Schema.TaggedError<ScreenshotsCliError>()(
  "ScreenshotsCliError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const ScreenshotsKnownError = Schema.Union([WorktreeWorkflowOffError, ScreenshotsCliError]);
const isScreenshotsKnownError = Schema.is(ScreenshotsKnownError);

const reportScreenshotsErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isScreenshotsKnownError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const isScreenshotsCliError = Schema.is(ScreenshotsCliError);

const toCliError = (cause: unknown) =>
  isScreenshotsCliError(cause)
    ? cause
    : new ScreenshotsCliError({
        detail: cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause),
        cause,
      });

export interface ScreenshotsCaptureCliOptions {
  readonly sha: string;
  readonly out: string;
  readonly screens?: ReadonlyArray<string> | undefined;
  readonly screensFile?: string | undefined;
  readonly flags?: Readonly<Record<string, string>> | undefined;
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly lockPath?: string | undefined;
  readonly holderPath?: string | undefined;
  readonly capturePassOverride?: ScreenshotsRunnerCaptureOptions["capturePassOverride"];
}

export const executeScreenshotsCapture = Effect.fn("cli.screenshots.capture")(function* (
  options: ScreenshotsCaptureCliOptions,
) {
  const { baseDir, paths } = yield* requireWorktreeWorkflowEnabledOffline(
    Option.fromNullishOr(options.baseDir),
  );
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);
  const screensFile = options.screensFile;
  const extraScreens =
    screensFile === undefined
      ? undefined
      : yield* Effect.try({ try: () => readScreensFile(screensFile), catch: toCliError });
  const lines: Array<string> = [];
  const result = yield* runScreenshotsCapture({
    sha: options.sha,
    outDir: options.out,
    screens: options.screens,
    extraScreens,
    screensFile,
    flags: options.flags,
    stateDir: paths.stateDir,
    baseDir,
    cwd,
    env: options.env,
    lockPath: options.lockPath,
    holderPath: options.holderPath,
    capturePassOverride: options.capturePassOverride,
    onLine: (line) => lines.push(line),
  }).pipe(
    Effect.mapError(toCliError),
    // Warnings matter most when the capture fails, so print them either way.
    Effect.ensuring(Effect.suspend(() => Effect.forEach(lines, Console.log, { discard: true }))),
  );

  yield* Console.log(`shot at ${result.sha.slice(0, 7)}`);
  return result;
});

export interface ScreenshotsDiffCliOptions {
  readonly beforeDir: string;
  readonly afterDir: string;
  readonly outDir: string;
  readonly noiseDir?: string | undefined;
  readonly cropsFile?: string | undefined;
  readonly removed?: ReadonlyArray<string> | undefined;
  readonly check?: ReadonlyArray<string> | undefined;
  readonly fuzzPct?: number | undefined;
  readonly baseDir?: string | undefined;
}

export const executeScreenshotsDiff = Effect.fn("cli.screenshots.diff")(function* (
  options: ScreenshotsDiffCliOptions,
) {
  yield* requireWorktreeWorkflowEnabledOffline(Option.fromNullishOr(options.baseDir));
  const result = yield* Effect.try({
    try: () =>
      runPixelDiff({
        beforeDir: options.beforeDir,
        afterDir: options.afterDir,
        outDir: options.outDir,
        noiseDir: options.noiseDir,
        cropsFile: options.cropsFile,
        removed: options.removed,
        check: options.check,
        fuzzPct: options.fuzzPct,
      }),
    catch: toCliError,
  });
  for (const line of result.lines) {
    yield* Console.log(line);
  }
  return result;
});

export interface ScreenshotsAttachCliOptions {
  readonly prUrl: string;
  readonly dir: string;
  readonly baseDir?: string | undefined;
  readonly gh?: GhRunner | undefined;
}

export const executeScreenshotsAttach = Effect.fn("cli.screenshots.attach")(function* (
  options: ScreenshotsAttachCliOptions,
) {
  yield* requireWorktreeWorkflowEnabledOffline(Option.fromNullishOr(options.baseDir));
  const stderrLines: Array<string> = [];
  const result = yield* Effect.try({
    try: () =>
      attachScreenshotsToPr({
        prUrl: options.prUrl,
        dir: options.dir,
        gh: options.gh,
        onStderr: (line) => stderrLines.push(line),
      }),
    catch: toCliError,
  });
  for (const line of stderrLines) {
    yield* Console.error(line);
  }
  for (const line of result.lines) {
    yield* Console.log(line);
  }
  return result;
});

export interface ScreenshotsDownCliOptions {
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export const executeScreenshotsDown = Effect.fn("cli.screenshots.down")(function* (
  options: ScreenshotsDownCliOptions,
) {
  const { paths } = yield* requireWorktreeWorkflowEnabledOffline(
    Option.fromNullishOr(options.baseDir),
  );
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);
  const result = yield* runScreenshotsDown({
    stateDir: paths.stateDir,
    cwd,
    env: options.env,
  }).pipe(Effect.mapError(toCliError));
  yield* Console.log(result.stopped ? `down (stopped pid ${result.pids.join(", ")})` : "down");
  return result;
});

export interface ScreenshotsSetupCliOptions {
  readonly configFile?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export const executeScreenshotsSetup = Effect.fn("cli.screenshots.setup")(function* (
  options: ScreenshotsSetupCliOptions,
) {
  const { paths } = yield* requireWorktreeWorkflowEnabledOffline(
    Option.fromNullishOr(options.baseDir),
  );
  const cwd = options.cwd ?? (yield* HostProcess.WorkingDirectory);
  const result = yield* runScreenshotsSetup({
    stateDir: paths.stateDir,
    cwd,
    env: options.env,
    configFile: options.configFile,
  }).pipe(Effect.mapError(toCliError));
  for (const line of result.lines) {
    yield* Console.log(line);
  }
  return result;
});

export function parseScreensFlag(raw: string): ReadonlyArray<string> {
  const parts = raw.split(",").map((name) => name.trim());
  if (parts.length === 0 || parts.some((name) => name.length === 0)) {
    throw new ScreenshotsCliError({
      detail: `t3 screenshots capture: invalid --screens value "${raw}" (provide a comma-separated list of non-empty screen names).`,
    });
  }
  return parts;
}

export function parseCaptureFlags(raw: ReadonlyArray<string>): Readonly<Record<string, string>> {
  const flags: Record<string, string> = {};
  for (const entry of raw) {
    const separator = entry.indexOf("=");
    const key = separator === -1 ? "" : entry.slice(0, separator).trim();
    if (key.length === 0) {
      throw new ScreenshotsCliError({
        detail: `t3 screenshots capture: invalid --flag value "${entry}" (use name=value).`,
      });
    }
    flags[key] = entry.slice(separator + 1);
  }
  return flags;
}

export function parseFuzzFlag(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ScreenshotsCliError({
      detail: `t3 screenshots diff: invalid --fuzz value "${raw}"`,
    });
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new ScreenshotsCliError({
      detail: `t3 screenshots diff: invalid --fuzz value "${raw}"`,
    });
  }
  return value;
}

const captureCommand = Command.make("capture", {
  baseDir: baseDirFlag,
  sha: Flag.String("sha").pipe(
    Flag.withDescription("Git commit SHA or ref to check out in the runner worktree."),
  ),
  out: Flag.String("out").pipe(
    Flag.withDescription("Output directory where captured PNG screenshots are written."),
  ),
  screens: Flag.String("screens").pipe(
    Flag.withDescription("Comma-separated subset of configured screen names to capture."),
    Flag.optional,
  ),
  screensFile: Flag.String("screens-file").pipe(
    Flag.withDescription(
      "JSON file listing screens for this pass. They replace configured screens of the same name.",
    ),
    Flag.optional,
  ),
  flag: Flag.String("flag").pipe(
    Flag.withDescription(
      "name=value query parameter added to every page in the pass, such as a colorway (repeatable).",
    ),
    Flag.atLeast(0),
  ),
}).pipe(
  Command.withDescription("Capture one screenshot pass on the runner worktree."),
  Command.withHandler(({ baseDir, sha, out, screens, screensFile, flag }) =>
    reportScreenshotsErrors(
      Effect.gen(function* () {
        const rawScreens = Option.getOrUndefined(screens);
        const parsedScreens =
          rawScreens === undefined
            ? undefined
            : yield* Effect.try({
                try: () => parseScreensFlag(rawScreens),
                catch: toCliError,
              });
        const flags = yield* Effect.try({
          try: () => parseCaptureFlags(flag),
          catch: toCliError,
        });
        yield* executeScreenshotsCapture({
          sha,
          out,
          screens: parsedScreens,
          screensFile: Option.getOrUndefined(screensFile),
          flags,
          baseDir: Option.getOrUndefined(baseDir),
        });
      }),
    ),
  ),
);

const diffCommand = Command.make("diff", {
  baseDir: baseDirFlag,
  noise: Flag.String("noise").pipe(
    Flag.withDescription("Directory holding a noise-baseline run of the before shots."),
    Flag.optional,
  ),
  crops: Flag.String("crops").pipe(
    Flag.withDescription("File listing hand-picked close-ups, outlines, and guide lines."),
    Flag.optional,
  ),
  removed: Flag.String("removed").pipe(
    Flag.withDescription("Before-only screen name removed by this PR (repeatable)."),
    Flag.atLeast(0),
  ),
  check: Flag.String("check").pipe(
    Flag.withDescription("Check-only screen name to diff without adding a row (repeatable)."),
    Flag.atLeast(0),
  ),
  fuzz: Flag.String("fuzz").pipe(
    Flag.withDescription("Color distance threshold in percent (default 3)."),
    Flag.withDefault("3"),
  ),
  before: Argument.String("before").pipe(
    Argument.withDescription("Directory of before PNG screenshots."),
  ),
  after: Argument.String("after").pipe(
    Argument.withDescription("Directory of after PNG screenshots."),
  ),
  out: Argument.String("out").pipe(
    Argument.withDescription("Output directory for close-ups, sheets, and rows.md."),
  ),
}).pipe(
  Command.withDescription("Pixel-diff before and after screenshots and generate contact sheets."),
  Command.withHandler(({ baseDir, noise, crops, removed, check, fuzz, before, after, out }) =>
    reportScreenshotsErrors(
      Effect.gen(function* () {
        const parsedFuzz = yield* Effect.try({
          try: () => parseFuzzFlag(fuzz),
          catch: toCliError,
        });
        yield* executeScreenshotsDiff({
          beforeDir: before,
          afterDir: after,
          outDir: out,
          noiseDir: Option.getOrUndefined(noise),
          cropsFile: Option.getOrUndefined(crops),
          removed,
          check,
          fuzzPct: parsedFuzz,
          baseDir: Option.getOrUndefined(baseDir),
        });
      }),
    ),
  ),
);

const attachCommand = Command.make("attach", {
  baseDir: baseDirFlag,
  prUrl: Argument.String("pr-url").pipe(Argument.withDescription("Full GitHub pull request URL.")),
  dir: Argument.String("dir").pipe(
    Argument.withDescription("Directory containing body.md and referenced ./<name>.png images."),
  ),
}).pipe(
  Command.withDescription("Upload screenshots from body.md to a GitHub pull request."),
  Command.withHandler(({ baseDir, prUrl, dir }) =>
    reportScreenshotsErrors(
      executeScreenshotsAttach({
        prUrl,
        dir,
        baseDir: Option.getOrUndefined(baseDir),
      }).pipe(Effect.asVoid),
    ),
  ),
);

const downCommand = Command.make("down", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Stop the screenshot runner's dev servers."),
  Command.withHandler(({ baseDir }) =>
    reportScreenshotsErrors(
      executeScreenshotsDown({
        baseDir: Option.getOrUndefined(baseDir),
      }).pipe(Effect.asVoid),
    ),
  ),
);

const setupCommand = Command.make("setup", {
  baseDir: baseDirFlag,
  config: Argument.String("config").pipe(
    Argument.withDescription(
      'JSON file with the "screenshots" block to write into <container>/t3.json.',
    ),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Move legacy wt screenshot caches into <container>/.t3-shots and show or write the screenshots config.",
  ),
  Command.withHandler(({ baseDir, config }) =>
    reportScreenshotsErrors(
      executeScreenshotsSetup({
        configFile: Option.getOrUndefined(config),
        baseDir: Option.getOrUndefined(baseDir),
      }).pipe(Effect.asVoid),
    ),
  ),
);

export const screenshotsCommand = Command.make("screenshots").pipe(
  Command.withDescription("Capture, diff, and attach pull request screenshots."),
  Command.withSubcommands([setupCommand, captureCommand, diffCommand, attachCommand, downCommand]),
);
