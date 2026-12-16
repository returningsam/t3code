import {
  ServerPreparePlaybookError,
  type ServerPreparePlaybookInput,
  type ServerPreparePlaybookResult,
} from "@t3tools/contracts";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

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
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const playbooksDir = path.join(config.stateDir, "playbooks");

  const prepare: PlaybookService["Service"]["prepare"] = Effect.fn("PlaybookService.prepare")(
    function* (input) {
      const playbook = PLAYBOOKS[input.playbook];
      const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(playbook.text));
      // In the state dir, never the project: nothing T3-specific may land in the agent's repo.
      // Named by content, so a thread that linked an older version keeps its file.
      const directory = path.join(playbooksDir, hash.slice(0, 12));
      const filePath = path.join(directory, playbook.fileName);
      yield* Effect.gen(function* () {
        if (yield* fs.exists(filePath)) return;
        yield* fs.makeDirectory(directory, { recursive: true });
        // An existing file is never rewritten, so it must appear whole.
        const staging = yield* fs.makeTempDirectoryScoped({ directory: playbooksDir });
        const stagedPath = path.join(staging, playbook.fileName);
        yield* fs.writeFileString(stagedPath, playbook.text);
        yield* fs.rename(stagedPath, filePath);
      }).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) => new ServerPreparePlaybookError({ playbook: playbook.id, cause }),
        ),
      );
      const link = serializeComposerFileLink(filePath);
      return {
        prompt:
          input.issueUrl === undefined
            ? `Read ${link} and follow it. `
            : `Read ${link} and follow it to implement ${input.issueUrl}. `,
      };
    },
  );

  return PlaybookService.of({ prepare });
});

export const layer = Layer.effect(PlaybookService, make);
