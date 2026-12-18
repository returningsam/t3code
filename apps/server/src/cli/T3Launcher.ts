import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

export interface T3LauncherPaths {
  /** What to tell an agent to run: the launcher's absolute path, or `t3` when it is missing. */
  readonly command: string;
  /** Ways an agent may name the launcher: its path, and `~/...` when it sits under home. */
  readonly forms: ReadonlyArray<string>;
}

const ON_PATH: T3LauncherPaths = { command: "t3", forms: [] };

/**
 * The `t3` launcher in T3 home's `bin`, which the desktop app installs. Agent shells may not have
 * it on PATH, so messages name it by path. Read on each call; `t3` from PATH unless provided.
 */
export class T3Launcher extends Context.Reference<Effect.Effect<T3LauncherPaths>>(
  "t3/cli/T3Launcher",
  { defaultValue: () => Effect.succeed(ON_PATH) },
) {}

/** Quotes a path for a shell command line when it needs it. */
const shellCommandWord = (word: string) =>
  /^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

export const layer = Layer.effect(
  T3Launcher,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const home = yield* HostProcess.HomeDirectory;
    const launcher = path.join(config.baseDir, "bin", platform === "win32" ? "t3.cmd" : "t3");
    const homePrefix = home.endsWith(path.sep) ? home : `${home}${path.sep}`;
    const paths: T3LauncherPaths = {
      command: shellCommandWord(launcher),
      forms: [
        launcher,
        ...(home !== "" && launcher.startsWith(homePrefix)
          ? [`~/${launcher.slice(homePrefix.length)}`]
          : []),
      ],
    };
    return fs.exists(launcher).pipe(
      Effect.orElseSucceed(() => false),
      Effect.map((exists) => (exists ? paths : ON_PATH)),
    );
  }),
);
