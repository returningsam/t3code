import {
  playbookAvailable,
  type PlaybookId,
  ServerPreparePlaybookError,
  type ServerPreparePlaybookInput,
  type ServerPreparePlaybookResult,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { coordinateSettingsSection } from "@t3tools/playbooks/coordinateSettings";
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

  const writeFileIfChanged = Effect.fn("PlaybookService.writeFileIfChanged")(function* (
    filePath: string,
    contents: string,
  ) {
    const existing = yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (existing !== contents) {
      yield* writeFileStringAtomically({ filePath, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    }
  });

  const writePlaybookFile = Effect.fn("PlaybookService.writePlaybookFile")(function* (
    playbookId: PlaybookId,
    text: string,
  ) {
    const playbook = PLAYBOOKS[playbookId];
    const references = "references" in playbook ? playbook.references : [];
    const digestSource =
      references.length === 0
        ? text
        : [text, ...references.flatMap((ref) => [ref.fileName, ref.text])]
            .map((part) => `${part.length}:${part}`)
            .join("");
    const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(digestSource));
    // In the state dir, never the project: nothing T3-specific may land in the agent's repo.
    // Named by content (including references), so a thread that linked an older version keeps its files.
    const dirPath = path.join(playbooksDir, hash);
    for (const ref of references) {
      yield* writeFileIfChanged(path.join(dirPath, "references", ref.fileName), ref.text);
    }
    const filePath = path.join(dirPath, playbook.fileName);
    yield* writeFileIfChanged(filePath, text);
    return `Read ${serializeComposerFileLink(filePath)} and follow it. `;
  });

  const renderStandalone = (
    settings: ServerSettingsValue,
    playbookId: Exclude<PlaybookId, "coordinate">,
  ): string => {
    const playbook = PLAYBOOKS[playbookId];
    const instructions = settings.playbooks[playbookId].instructions ?? playbook.text;
    if (playbookId === "screenshots" || playbookId === "clean") {
      return `${instructions.trimEnd()}\n`;
    }
    const reviewSettings = reviewSettingsSection(settings.playbooks.reviewers, { sizing: "risk" });
    const companion =
      playbookId === "implement" && !settings.playbooks.screenshots.enabled
        ? [
            "",
            "## Companion playbooks",
            "",
            "- Screenshots playbook: turned off in Settings. Do not launch or message a screenshot generator thread; put any drafted screenshot request in the report and ask the user to enable it under Settings -> Labs -> Worktree workflow.",
            "",
          ].join("\n")
        : "";
    return `${instructions.trimEnd()}\n\n${reviewSettings}${companion}`;
  };

  const prepareCompanion = (
    settings: ServerSettingsValue,
    playbookId: "implement" | "screenshots",
  ) =>
    settings.playbooks[playbookId].enabled
      ? writePlaybookFile(playbookId, renderStandalone(settings, playbookId)).pipe(
          Effect.map((prompt) => prompt.trimEnd()),
        )
      : Effect.succeed(null);

  const prepare: PlaybookService["Service"]["prepare"] = Effect.fn("PlaybookService.prepare")(
    function* (input) {
      const playbook = PLAYBOOKS[input.playbook];
      const fail = (cause: unknown) =>
        new ServerPreparePlaybookError({ playbook: playbook.id, reason: "failed", cause });
      const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(fail));
      if (!playbookAvailable(settings, playbook.id)) {
        return yield* new ServerPreparePlaybookError({ playbook: playbook.id, reason: "disabled" });
      }
      const prompt = yield* Effect.gen(function* () {
        if (playbook.id !== "coordinate") {
          return yield* writePlaybookFile(playbook.id, renderStandalone(settings, playbook.id));
        }
        const [implementPrompt, screenshotsPrompt] = yield* Effect.all([
          prepareCompanion(settings, "implement"),
          prepareCompanion(settings, "screenshots"),
        ]);
        const instructions = settings.playbooks.coordinate.instructions ?? playbook.text;
        const text = `${instructions.trimEnd()}\n\n${coordinateSettingsSection({
          coordinate: settings.coordinate,
          implementPrompt,
          screenshotsPrompt,
        })}`;
        return yield* writePlaybookFile("coordinate", text);
      }).pipe(Effect.mapError(fail));
      return { prompt };
    },
  );

  return PlaybookService.of({ prepare });
});

export const layer = Layer.effect(PlaybookService, make);

/** Treats every playbook as disabled, for test layers that do not mount playbook storage. */
export const layerDisabled = Layer.succeed(
  PlaybookService,
  PlaybookService.of({
    prepare: Effect.fn("PlaybookService.prepare")(function* ({ playbook }) {
      return yield* new ServerPreparePlaybookError({ playbook, reason: "disabled" });
    }),
  }),
);
