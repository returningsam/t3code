import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as PlaybookService from "./PlaybookService.ts";

const TestLayer = PlaybookService.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-playbook-service-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("writes the playbook once under the state dir and links it from the prompt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const playbooks = yield* PlaybookService.PlaybookService;
    const issueUrl = "https://github.com/acme/app/issues/12";

    const fromDescription = yield* playbooks.prepare({ playbook: "implement" });
    const fromIssue = yield* playbooks.prepare({ playbook: "implement", issueUrl });

    const playbooksDir = path.join(config.stateDir, "playbooks");
    const folders = yield* fs.readDirectory(playbooksDir);
    assert.lengthOf(folders, 1);
    const filePath = path.join(playbooksDir, folders[0]!, "implement-playbook.md");
    assert.equal(yield* fs.readFileString(filePath), PLAYBOOKS.implement.text);
    const link = serializeComposerFileLink(filePath);
    assert.equal(fromDescription.prompt, `Read ${link} and follow it. `);
    assert.equal(fromIssue.prompt, `Read ${link} and follow it to implement ${issueUrl}. `);
  }).pipe(Effect.provide(TestLayer)),
);
