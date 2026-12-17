import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

export class WorktreeWorkflowOffError extends Schema.TaggedError<WorktreeWorkflowOffError>()(
  "WorktreeWorkflowOffError",
  {},
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return "Worktree workflow tools are off. Turn on Settings > Labs > Worktree workflow tools to use this command.";
  }
}

const resolveOfflineCliPaths = Effect.fn("cli.resolveOfflineCliPaths")(function* (
  baseDirFlag: Option.Option<string>,
) {
  const envHome = yield* Config.String("T3CODE_HOME").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const devUrl = yield* Config.URL("VITE_DEV_SERVER_URL").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<URL>()),
    Effect.map(Option.getOrUndefined),
  );
  const explicitBaseDir = Option.firstSomeOf([baseDirFlag, envHome]).pipe(
    Option.filter((value) => value.trim().length > 0),
  );
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(explicitBaseDir));
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: Option.isSome(explicitBaseDir),
  });
  return { baseDir, paths };
});

/**
 * Resolves the T3 home offline and refuses the command unless `settings.worktreeWorkflowEnabled`
 * is on in `settings.json` (with any installed managed policy applied).
 */
export const requireWorktreeWorkflowEnabledOffline = Effect.fn(
  "cli.requireWorktreeWorkflowEnabledOffline",
)(function* (baseDirFlag: Option.Option<string>) {
  const { baseDir, paths } = yield* resolveOfflineCliPaths(baseDirFlag);
  const existingPolicy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const readSettings = ServerSettings.readServerSettingsAtPath(paths.settingsPath);
  const settings = Option.isSome(existingPolicy)
    ? yield* readSettings.pipe(
        Effect.provideService(ManagedPolicy.ManagedPolicy, existingPolicy.value),
      )
    : yield* readSettings.pipe(
        Effect.provide(
          ManagedPolicy.layer.pipe(
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
          ),
        ),
      );
  if (!settings.worktreeWorkflowEnabled) {
    return yield* new WorktreeWorkflowOffError();
  }
  return { baseDir, paths, settings };
});
