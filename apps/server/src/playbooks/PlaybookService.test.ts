import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { PlaybookId } from "@t3tools/contracts/playbooks";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type Playbook, PLAYBOOKS, playbookMainText } from "@t3tools/playbooks/registry";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as PlaybookService from "./PlaybookService.ts";

const linkedMain = (playbook: Playbook, body: string) => playbookMainText(playbook, body, "linked");

const TestLayer = PlaybookService.layer.pipe(
  Layer.provideMerge(ServerSettingsService.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-playbook-service-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// The file the prompt links, found among the written versions.
const prepareAndRead = (playbook: PlaybookId = "implement") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const { prompt } = yield* (yield* PlaybookService.PlaybookService).prepare({
      playbook,
    });
    const playbooksDir = path.join(config.stateDir, "playbooks");
    const filePath = (yield* fs.readDirectory(playbooksDir))
      .map((folder) => path.join(playbooksDir, folder, PLAYBOOKS[playbook].fileName))
      .find(
        (candidate) => prompt === `Read ${serializeComposerFileLink(candidate)} and follow it. `,
      );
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

    const first = yield* prepareAndRead("implement");
    const again = yield* prepareAndRead("implement");
    assert.equal(again.filePath, first.filePath);
    assert.lengthOf(yield* fs.readDirectory(path.join(config.stateDir, "playbooks")), 1);
    assert.isTrue(
      first.text.startsWith(linkedMain(PLAYBOOKS.implement, PLAYBOOKS.implement.text.trimEnd())),
    );
    assert.include(first.text, "Size the review from 1 to 5 by risk");
    assert.include(first.text, "slots 1 to 3");
    assert.notInclude(first.text, "Run 3 reviewers, one per slot:");

    yield* fs.writeFileString(first.filePath, first.text.slice(0, 10));
    assert.equal((yield* prepareAndRead("implement")).text, first.text);

    yield* settings.updateSettings({
      playbooks: {
        reviewers: [
          { provider: null, model: null },
          { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
        ],
        implement: { instructions: "# My playbook\n" },
      },
    });
    const edited = yield* prepareAndRead("implement");
    assert.notEqual(edited.filePath, first.filePath);
    assert.equal(
      edited.text,
      linkedMain(
        PLAYBOOKS.implement,
        [
          "# My playbook",
          "",
          "## Review settings",
          "",
          "Size the review from 1 to 5 by risk, or use an explicit count from the message that linked this file. Apply slots 1 to 2 in order up to the chosen reviewer count; ignore unused slots when running fewer reviewers, and run any reviewers past slot 2 as automatic slots.",
          "",
          "1. Automatic: route automatically by lens using the review rules, mixing top-tier model families on 3+ and risk-flag reviews.",
          '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
          "",
        ].join("\n"),
      ),
    );
    // The thread that linked the first version still finds it.
    assert.equal(yield* fs.readFileString(first.filePath), first.text);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "writes the review playbook with risk-sizing slot overrides and custom instructions",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ worktreeWorkflowEnabled: true });

      const builtIn = yield* prepareAndRead("review");
      assert.isTrue(builtIn.filePath.endsWith(`/${PLAYBOOKS.review.fileName}`));
      assert.isTrue(
        builtIn.text.startsWith(linkedMain(PLAYBOOKS.review, PLAYBOOKS.review.text.trimEnd())),
      );
      assert.include(builtIn.text, "Size the review from 1 to 5 by risk");
      assert.include(builtIn.text, "slots 1 to 3");
      assert.notInclude(builtIn.text, "Run 3 reviewers, one per slot:");

      yield* settings.updateSettings({
        playbooks: {
          reviewers: [
            { provider: null, model: null },
            { provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
          ],
          review: { instructions: "# Custom review\n" },
        },
      });
      const edited = yield* prepareAndRead("review");
      assert.notEqual(edited.filePath, builtIn.filePath);
      assert.isTrue(
        edited.text.startsWith(
          linkedMain(PLAYBOOKS.review, "# Custom review\n\n## Review settings\n"),
        ),
      );
      assert.include(
        edited.text,
        '2. Pass `target: { providerInstanceId: "codex", model: "gpt-5.5" }` and no `routingRole`.',
      );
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

it.effect("refuses Review while Review is turned off without blocking Implement", () =>
  Effect.gen(function* () {
    yield* (yield* ServerSettingsService).updateSettings({
      worktreeWorkflowEnabled: true,
      playbooks: { review: { enabled: false } },
    });
    const error = yield* (yield* PlaybookService.PlaybookService)
      .prepare({ playbook: "review" })
      .pipe(Effect.flip);
    assert.equal(error.reason, "disabled");
    const implement = yield* prepareAndRead("implement");
    assert.isTrue(implement.filePath.endsWith(`/${PLAYBOOKS.implement.fileName}`));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("refuses while the Labs worktree workflow is off", () =>
  Effect.gen(function* () {
    for (const playbook of ["implement", "review", "screenshots", "coordinate", "clean"] as const) {
      const error = yield* (yield* PlaybookService.PlaybookService)
        .prepare({ playbook })
        .pipe(Effect.flip);
      assert.equal(error.reason, "disabled");
    }
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("writes the screenshots playbook without appending review settings", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({ worktreeWorkflowEnabled: true });

    const clean = yield* prepareAndRead("clean");
    assert.isTrue(clean.filePath.endsWith(`/${PLAYBOOKS.clean.fileName}`));
    assert.equal(clean.text, `${PLAYBOOKS.clean.text.trimEnd()}\n`);

    const builtIn = yield* prepareAndRead("screenshots");
    assert.isTrue(builtIn.filePath.endsWith(`/${PLAYBOOKS.screenshots.fileName}`));
    assert.equal(
      builtIn.text,
      linkedMain(PLAYBOOKS.screenshots, `${PLAYBOOKS.screenshots.text.trimEnd()}\n`),
    );
    assert.notInclude(builtIn.text, "## Review settings");

    yield* settings.updateSettings({
      playbooks: {
        screenshots: { instructions: "# Custom screenshots playbook\n" },
      },
    });
    const edited = yield* prepareAndRead("screenshots");
    assert.notEqual(edited.filePath, builtIn.filePath);
    assert.equal(edited.text, linkedMain(PLAYBOOKS.screenshots, "# Custom screenshots playbook\n"));
    assert.notInclude(edited.text, "## Review settings");
  }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "refuses Screenshots while Screenshots is turned off without blocking other playbooks",
  () =>
    Effect.gen(function* () {
      yield* (yield* ServerSettingsService).updateSettings({
        worktreeWorkflowEnabled: true,
        playbooks: { screenshots: { enabled: false } },
      });
      const error = yield* (yield* PlaybookService.PlaybookService)
        .prepare({ playbook: "screenshots" })
        .pipe(Effect.flip);
      assert.equal(error.reason, "disabled");
      const implement = yield* prepareAndRead("implement");
      assert.isTrue(implement.filePath.endsWith(`/${PLAYBOOKS.implement.fileName}`));
      assert.include(implement.text, "Screenshots playbook: turned off in Settings.");
    }).pipe(Effect.provide(TestLayer)),
);

it.effect(
  "writes the coordinate playbook with limits and prepared companion playbooks without requiring workflowsEnabled",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        worktreeWorkflowEnabled: true,
        workflowsEnabled: false,
        coordinate: { concurrency: 4, maxFixRounds: 1 },
      });

      const builtIn = yield* prepareAndRead("coordinate");
      const implement = yield* prepareAndRead("implement");
      const screenshots = yield* prepareAndRead("screenshots");
      assert.isTrue(builtIn.filePath.endsWith(`/${PLAYBOOKS.coordinate.fileName}`));
      assert.isTrue(
        builtIn.text.startsWith(
          linkedMain(PLAYBOOKS.coordinate, PLAYBOOKS.coordinate.text.trimEnd()),
        ),
      );
      assert.notInclude(builtIn.text, "## Review settings");
      assert.include(builtIn.text, "Default concurrency: 4 pull request threads running at once.");
      assert.include(
        builtIn.text,
        "Max automatic fix rounds: 1 per pull request before asking the user.",
      );
      assert.include(
        builtIn.text,
        `Read ${serializeComposerFileLink(implement.filePath)} and follow it.`,
      );
      assert.include(
        builtIn.text,
        `Read ${serializeComposerFileLink(screenshots.filePath)} and follow it.`,
      );

      // Editing a companion playbook updates the coordinate hash so new threads link the fresh copy.
      yield* settings.updateSettings({
        playbooks: {
          implement: { instructions: "# Updated implement\n" },
          screenshots: { enabled: false },
          coordinate: { instructions: "# Custom coordinate\n" },
        },
        coordinate: { concurrency: 1, maxFixRounds: 0 },
      });
      const edited = yield* prepareAndRead("coordinate");
      assert.notEqual(edited.filePath, builtIn.filePath);
      assert.isTrue(
        edited.text.startsWith(
          linkedMain(PLAYBOOKS.coordinate, "# Custom coordinate\n\n## Coordinate settings\n"),
        ),
      );
      assert.include(edited.text, "Default concurrency: 1 pull request thread running at once.");
      assert.include(
        edited.text,
        "Max automatic fix rounds: 0 per pull request (ask the user before starting the first fix round).",
      );
      assert.notInclude(edited.text, implement.filePath);
      assert.include(edited.text, "Screenshots playbook: turned off in Settings.");
    }).pipe(Effect.provide(TestLayer)),
);

it.effect("omits a disabled implement playbook when preparing coordinate", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    yield* (yield* ServerSettingsService).updateSettings({
      worktreeWorkflowEnabled: true,
      playbooks: { implement: { enabled: false }, screenshots: { enabled: false } },
    });
    const prepared = yield* prepareAndRead("coordinate");
    assert.include(prepared.text, "Implement playbook: turned off in Settings.");
    assert.lengthOf(yield* fs.readDirectory(path.join(config.stateDir, "playbooks")), 1);
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("refuses Coordinate while Coordinate is turned off without blocking Implement", () =>
  Effect.gen(function* () {
    yield* (yield* ServerSettingsService).updateSettings({
      worktreeWorkflowEnabled: true,
      playbooks: { coordinate: { enabled: false } },
    });
    const error = yield* (yield* PlaybookService.PlaybookService)
      .prepare({ playbook: "coordinate" })
      .pipe(Effect.flip);
    assert.equal(error.reason, "disabled");
    const implement = yield* prepareAndRead("implement");
    assert.isTrue(implement.filePath.endsWith(`/${PLAYBOOKS.implement.fileName}`));
  }).pipe(Effect.provide(TestLayer)),
);

it.effect("writes and repairs companion reference files beside built-in and edited playbooks", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({ worktreeWorkflowEnabled: true });

    const builtIn = yield* prepareAndRead("implement");
    const builtInDir = path.dirname(builtIn.filePath);
    for (const ref of PLAYBOOKS.implement.references) {
      const refPath = path.join(builtInDir, "references", ref.fileName);
      assert.equal(yield* fs.readFileString(refPath), ref.text);
    }

    const firstRef = PLAYBOOKS.implement.references[0]!;
    const firstRefPath = path.join(builtInDir, "references", firstRef.fileName);
    yield* fs.remove(firstRefPath);
    yield* prepareAndRead("implement");
    assert.equal(yield* fs.readFileString(firstRefPath), firstRef.text);

    yield* settings.updateSettings({
      playbooks: { implement: { instructions: "# Edited\n\nRead `references/coordinated.md`.\n" } },
    });
    const edited = yield* prepareAndRead("implement");
    const editedDir = path.dirname(edited.filePath);
    assert.notEqual(editedDir, builtInDir);
    assert.equal(
      yield* fs.readFileString(path.join(editedDir, "references", "coordinated.md")),
      PLAYBOOKS.implement.references.find((ref) => ref.fileName === "coordinated.md")?.text,
    );
    assert.equal(yield* fs.readFileString(firstRefPath), firstRef.text);

    const coordinate = yield* prepareAndRead("coordinate");
    const coordinateDir = path.dirname(coordinate.filePath);
    for (const ref of PLAYBOOKS.coordinate.references) {
      assert.equal(
        yield* fs.readFileString(path.join(coordinateDir, "references", ref.fileName)),
        ref.text,
      );
    }
  }).pipe(Effect.provide(TestLayer)),
);
