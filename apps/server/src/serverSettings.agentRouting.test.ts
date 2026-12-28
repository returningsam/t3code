import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "./serverSettings.ts";

const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3code-agent-routing-settings-test-" }),
      ),
    ),
  );

const shots = {
  followCaller: false,
  candidates: [{ provider: "claudeAgent", model: "claude-sonnet-5-5", effort: "high" }],
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("agentRouting settings", (it) => {
  it.effect("saves sparse overrides and keeps them across unrelated saves", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;

      yield* service.updateSettings({ agentRouting: { gapPoints: 5 } });
      yield* service.updateSettings({ agentRouting: { roles: { shots } } });
      const file = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(file.agentRouting, { gapPoints: 5, roles: { shots } });

      yield* service.updateSettings({ agentUsageLimitsVisible: true });
      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.agentRouting.gapPoints, 5);
      assert.deepEqual(saved.agentRouting.roles.shots, shots);
      assert.isNull(saved.agentRouting.roles.question);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("drops a bad hand-edited override alone and still saves", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          agentRouting: { hardFloorPercent: 150, gapPoints: 20, roles: { shots, question: 1 } },
        }),
      );

      const settings = yield* service.getSettings;
      assert.isNull(settings.agentRouting.hardFloorPercent);
      assert.equal(settings.agentRouting.gapPoints, 20);
      assert.isNull(settings.agentRouting.roles.question);

      yield* service.updateSettings({ agentUsageLimitsVisible: true });
      const file = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(file.agentRouting, { gapPoints: 20, roles: { shots } });
    }).pipe(Effect.provide(layerServerSettings())),
  );
});
