import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";

/**
 * Whether the container layout applies, read on each call from the Labs worktree workflow switch.
 * Off, nothing reads or writes a container's t3.json or `.wt` file. Off unless provided.
 */
export class ContainerLayoutEnabled extends Context.Reference<Effect.Effect<boolean>>(
  "t3/vcs/ContainerLayoutEnabled",
  { defaultValue: () => Effect.succeed(false) },
) {}

export const layer = Layer.effect(
  ContainerLayoutEnabled,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.worktreeWorkflowEnabled),
      Effect.orElseSucceed(() => false),
    );
  }),
);

/** Turns the container layout on, for tests of the layout itself. */
export const layerEnabled = Layer.succeed(ContainerLayoutEnabled, Effect.succeed(true));
