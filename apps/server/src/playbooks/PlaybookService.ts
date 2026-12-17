import {
  playbookAvailable,
  ServerPreparePlaybookError,
  type ServerPreparePlaybookInput,
  type ServerPreparePlaybookResult,
} from "@t3tools/contracts";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { reviewSettingsSection } from "@t3tools/playbooks/reviewSettings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Writes a playbook where an agent can read it, and returns composer text that links it. */
export class PlaybookService extends Context.Service<
  PlaybookService,
  {
    readonly prepare: (
      input: ServerPreparePlaybookInput,
    ) => Effect.Effect<ServerPreparePlaybookResult, ServerPreparePlaybookError>;
  }
>()("t3/playbooks/PlaybookService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const playbooksDir = path.join(config.stateDir, "playbooks");

  const prepare: PlaybookService["Service"]["prepare"] = Effect.fn("PlaybookService.prepare")(
    function* (input) {
      const playbook = PLAYBOOKS[input.playbook];
      const fail = (cause: unknown) =>
        new ServerPreparePlaybookError({ playbook: playbook.id, reason: "failed", cause });
      const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(fail));
      if (!playbookAvailable(settings, playbook.id)) {
        return yield* new ServerPreparePlaybookError({ playbook: playbook.id, reason: "disabled" });
      }
      const instructions = settings.playbooks[playbook.id].instructions ?? playbook.text;
      const text =
        playbook.id === "screenshots"
          ? `${instructions.trimEnd()}\n`
          : `${instructions.trimEnd()}\n\n${reviewSettingsSection(
              settings.playbooks.reviewers,
              playbook.id === "review" ? { sizing: "risk" } : undefined,
            )}`;
      const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
      // In the state dir, never the project: nothing T3-specific may land in the agent's repo.
      // Named by content, so a thread that linked an older version keeps its file.
      const filePath = path.join(playbooksDir, hash, playbook.fileName);
      yield* Effect.gen(function* () {
        const existing = yield* fs.readFileString(filePath).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
        );
        if (existing === text) return;
        yield* writeFileStringAtomically({ filePath, contents: text }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      }).pipe(Effect.mapError(fail));
      return { prompt: `Read ${serializeComposerFileLink(filePath)} and follow it. ` };
    },
  );

  return PlaybookService.of({ prepare });
});

export const layer = Layer.effect(PlaybookService, make);
