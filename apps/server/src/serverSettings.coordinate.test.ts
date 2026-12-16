import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { coordinateAvailable, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "./serverSettings.ts";

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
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
        enabled: true,
        concurrency: 3,
        maxFixRounds: 2,
      });

      yield* service.updateSettings({ coordinate: { concurrency: 5 } });
      yield* service.updateSettings({ coordinate: { maxFixRounds: 0, enabled: false } });
      assert.deepEqual((yield* service.getSettings).coordinate, {
        enabled: false,
        concurrency: 5,
        maxFixRounds: 0,
      });
      assert.deepEqual((yield* readFile).coordinate, {
        enabled: false,
        concurrency: 5,
        maxFixRounds: 0,
      });

      yield* service.updateSettings({
        coordinate: { enabled: true, concurrency: 3, maxFixRounds: 2 },
      });
      assert.notProperty(yield* readFile, "coordinate");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("falls back per field for hand-edited invalid values", () =>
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
      assert.deepEqual(settings.coordinate, {
        enabled: false,
        concurrency: 3,
        maxFixRounds: 2,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it("evaluates coordinateAvailable across all three toggles", () => {
    assert.isFalse(coordinateAvailable(DEFAULT_SERVER_SETTINGS));
    assert.isFalse(
      coordinateAvailable({
        ...DEFAULT_SERVER_SETTINGS,
        worktreeWorkflowEnabled: true,
        workflowsEnabled: false,
      }),
    );
    assert.isFalse(
      coordinateAvailable({
        ...DEFAULT_SERVER_SETTINGS,
        worktreeWorkflowEnabled: false,
        workflowsEnabled: true,
      }),
    );
    assert.isFalse(
      coordinateAvailable({
        ...DEFAULT_SERVER_SETTINGS,
        worktreeWorkflowEnabled: true,
        workflowsEnabled: true,
        coordinate: { ...DEFAULT_SERVER_SETTINGS.coordinate, enabled: false },
      }),
    );
    assert.isTrue(
      coordinateAvailable({
        ...DEFAULT_SERVER_SETTINGS,
        worktreeWorkflowEnabled: true,
        workflowsEnabled: true,
      }),
    );
  });
});
