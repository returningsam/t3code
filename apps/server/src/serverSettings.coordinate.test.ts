import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { playbookAvailable } from "@t3tools/contracts/playbooks";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "./serverSettings.ts";

const layerServerSettings = (policy?: Parameters<typeof ManagedPolicy.layerTest>[0]) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-coordinate-settings-" })),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("coordinate settings", (it) => {
  it.effect("stores only non-default fields and merges coordinate patches", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const readFile = fs
        .readFileString(config.settingsPath)
        .pipe(Effect.map((raw) => JSON.parse(raw)));

      assert.deepEqual((yield* service.getSettings).coordinate, {
        concurrency: 3,
        maxFixRounds: 2,
      });

      yield* service.updateSettings({ coordinate: { concurrency: 5 } });
      yield* service.updateSettings({
        coordinate: { maxFixRounds: 0 },
        playbooks: { coordinate: { enabled: false, instructions: "# Custom" } },
      });
      const updated = yield* service.getSettings;
      assert.deepEqual(updated.coordinate, { concurrency: 5, maxFixRounds: 0 });
      assert.deepEqual(updated.playbooks.coordinate, { enabled: false, instructions: "# Custom" });
      assert.deepEqual((yield* readFile).coordinate, { concurrency: 5, maxFixRounds: 0 });
      assert.deepEqual((yield* readFile).playbooks, {
        coordinate: { enabled: false, instructions: "# Custom" },
      });

      yield* service.updateSettings({
        coordinate: { concurrency: 3, maxFixRounds: 2 },
        playbooks: { coordinate: { enabled: true, instructions: null } },
      });
      const reset = yield* readFile;
      assert.notProperty(reset, "coordinate");
      assert.notProperty(reset, "playbooks");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("falls back per field for hand-edited invalid values and keeps legacy enabled", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          coordinate: {
            enabled: false,
            concurrency: 99,
            maxFixRounds: -1,
          },
        }),
      );

      const settings = yield* service.getSettings;
      assert.deepEqual(settings.coordinate, { concurrency: 3, maxFixRounds: 2 });
      assert.isFalse(settings.playbooks.coordinate.enabled);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("prefers playbooks.coordinate.enabled over the legacy coordinate.enabled key", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          coordinate: { enabled: false },
          playbooks: { coordinate: { enabled: true } },
        }),
      );

      assert.isTrue((yield* service.getSettings).playbooks.coordinate.enabled);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "falls back to legacy coordinate.enabled when playbooks.coordinate.enabled is invalid",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            coordinate: { enabled: false },
            playbooks: { coordinate: { enabled: null } },
          }),
        );

        assert.isFalse((yield* service.getSettings).playbooks.coordinate.enabled);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "preserves a legacy coordinate.enabled opt-out across unrelated writes under a matching policy default",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({ coordinate: { enabled: false } }),
        );

        yield* service.updateSettings({ coordinate: { concurrency: 4 } });
        const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(persisted.playbooks, { coordinate: { enabled: false } });
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              "playbooks.coordinate.enabled": { value: false, locked: false },
            },
          }),
        ),
      ),
  );

  it("gates coordinate playbook availability on worktreeWorkflowEnabled and its own switch without workflowsEnabled", () => {
    assert.isFalse(playbookAvailable(DEFAULT_SERVER_SETTINGS, "coordinate"));
    assert.isTrue(
      playbookAvailable(
        {
          ...DEFAULT_SERVER_SETTINGS,
          worktreeWorkflowEnabled: true,
          workflowsEnabled: false,
        },
        "coordinate",
      ),
    );
    assert.isFalse(
      playbookAvailable(
        {
          ...DEFAULT_SERVER_SETTINGS,
          worktreeWorkflowEnabled: false,
          workflowsEnabled: true,
        },
        "coordinate",
      ),
    );
    assert.isFalse(
      playbookAvailable(
        {
          ...DEFAULT_SERVER_SETTINGS,
          worktreeWorkflowEnabled: true,
          workflowsEnabled: true,
          playbooks: {
            ...DEFAULT_SERVER_SETTINGS.playbooks,
            coordinate: { ...DEFAULT_SERVER_SETTINGS.playbooks.coordinate, enabled: false },
          },
        },
        "coordinate",
      ),
    );
  });
});
