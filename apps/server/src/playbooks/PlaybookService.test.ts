import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PlaybookService from "./PlaybookService.ts";

const TestLayer = PlaybookService.layer.pipe(
  Layer.provideMerge(ServerSettingsService.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-playbook-service-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// The file the prompt links, found among the written versions.
const prepareAndRead = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const { prompt } = yield* (yield* PlaybookService.PlaybookService).prepare({
    playbook: "implement",
  });
  const playbooksDir = path.join(config.stateDir, "playbooks");
  const filePath = (yield* fs.readDirectory(playbooksDir))
    .map((folder) => path.join(playbooksDir, folder, PLAYBOOKS.implement.fileName))
    .find((candidate) => prompt === `Read ${serializeComposerFileLink(candidate)} and follow it. `);
  assert.isDefined(filePath);
  return { filePath: filePath!, text: yield* fs.readFileString(filePath!) };
});

it.effect("writes the playbook and its review settings once per content", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({ worktreeWorkflowEnabled: true });

    const first = yield* prepareAndRead;
    const again = yield* prepareAndRead;
    assert.equal(again.filePath, first.filePath);
    assert.lengthOf(yield* fs.readDirectory(path.join(config.stateDir, "playbooks")), 1);
    assert.isTrue(first.text.startsWith(PLAYBOOKS.implement.text.trimEnd()));
    assert.include(first.text, "Run 3 reviewers, one per slot:");

    yield* fs.writeFileString(first.filePath, first.text.slice(0, 10));
    assert.equal((yield* prepareAndRead).text, first.text);

    yield* settings.updateSettings({
      playbooks: {
        reviewers: [
          { provider: null, model: null },
          { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
        ],
        implement: { instructions: "# My playbook\n" },
      },
    });
    const edited = yield* prepareAndRead;
    assert.notEqual(edited.filePath, first.filePath);
    assert.equal(
      edited.text,
      [
        "# My playbook",
        "",
        "## Review settings",
        "",
        "Run 2 reviewers, one per slot:",
        "",
        "1. Automatic: pass `routingRole` for its lens.",
        '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
        "",
      ].join("\n"),
    );
    // The thread that linked the first version still finds it.
    assert.equal(yield* fs.readFileString(first.filePath), first.text);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("refuses while Implement is turned off", () =>
  Effect.gen(function* () {
    yield* (yield* ServerSettingsService).updateSettings({
      worktreeWorkflowEnabled: true,
      playbooks: { implement: { enabled: false } },
    });
    const error = yield* (yield* PlaybookService.PlaybookService)
      .prepare({ playbook: "implement" })
      .pipe(Effect.flip);
    assert.equal(error.reason, "disabled");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("refuses while the Labs worktree workflow is off", () =>
  Effect.gen(function* () {
    const error = yield* (yield* PlaybookService.PlaybookService)
      .prepare({ playbook: "implement" })
      .pipe(Effect.flip);
    assert.equal(error.reason, "disabled");
  }).pipe(Effect.provide(TestLayer)),
);
