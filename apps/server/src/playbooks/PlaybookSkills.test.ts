import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { PlaybookSkillProviderStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ServerSettingsService } from "../serverSettings.ts";
import * as PlaybookSkills from "./PlaybookSkills.ts";

// Every test installs into a scratch home, never the real provider folders.
const withScratchHome = <A, E>(
  use: (
    home: string,
  ) => Effect.Effect<
    A,
    E,
    PlaybookSkills.PlaybookSkills | ServerSettingsService | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-playbook-skills-" });
    return yield* use(home).pipe(
      Effect.provide(
        PlaybookSkills.layer.pipe(Layer.provideMerge(ServerSettingsService.layerTest())),
      ),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const statesOf = (status: PlaybookSkillProviderStatus | undefined) =>
  Object.fromEntries((status?.entries ?? []).map((entry) => [entry.name, entry.state]));

it.effect("installs free names, skips the user's own files, and removes only its own", () =>
  withScratchHome((home) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const skills = yield* PlaybookSkills.PlaybookSkills;
      const settings = yield* ServerSettingsService;
      const claude = path.join(home, ".claude");
      const ownSkill = path.join(claude, "skills", "clean", "SKILL.md");
      const ownAgent = path.join(claude, "agents", "herd-reviewer-high.md");
      yield* fs.makeDirectory(path.dirname(ownSkill), { recursive: true });
      yield* fs.makeDirectory(path.dirname(ownAgent), { recursive: true });
      yield* fs.writeFileString(ownSkill, "---\nname: clean\n---\n\nMine.\n");
      yield* fs.writeFileString(ownAgent, "---\nname: herd-reviewer-high\n---\n\nMine.\n");

      assert.equal((yield* skills.install.pipe(Effect.flip)).reason, "disabled");
      yield* settings.updateSettings({
        worktreeWorkflowEnabled: true,
        playbooks: { screenshots: { enabled: false } },
      });

      const installed = yield* skills.install;
      const antigravity = installed.providers.find((entry) => entry.provider === "antigravity");
      assert.isFalse(antigravity?.available);
      assert.isFalse(yield* fs.exists(path.join(home, ".gemini")));
      assert.deepEqual(statesOf(installed.providers.find((entry) => entry.provider === "claude")), {
        implement: "current",
        "herd-review": "current",
        screenshots: "missing",
        coordinate: "current",
        clean: "conflict",
        "herd-reviewer-medium": "current",
        "herd-reviewer-high": "conflict",
        "herd-reviewer-xhigh": "current",
      });
      assert.equal(yield* fs.readFileString(ownSkill), "---\nname: clean\n---\n\nMine.\n");
      assert.equal(
        yield* fs.readFileString(ownAgent),
        "---\nname: herd-reviewer-high\n---\n\nMine.\n",
      );

      const implement = path.join(claude, "skills", "implement");
      for (const file of ["SKILL.md", path.join("references", "terminal.md")]) {
        assert.include(
          yield* fs.readFileString(path.join(implement, file)),
          "t3-code-managed: implement",
        );
      }
      assert.include(
        yield* fs.readFileString(path.join(claude, "agents", "herd-reviewer-xhigh.md")),
        "disallowedTools: Edit, Write, NotebookEdit, Agent",
      );

      const notes = path.join(implement, "notes.md");
      yield* fs.writeFileString(notes, "Mine.\n");
      const removed = yield* skills.uninstall;
      assert.deepEqual(statesOf(removed.providers.find((entry) => entry.provider === "claude")), {
        // The folder now holds only the user's file, so the name is theirs.
        implement: "conflict",
        "herd-review": "missing",
        screenshots: "missing",
        coordinate: "missing",
        clean: "conflict",
        "herd-reviewer-medium": "missing",
        "herd-reviewer-high": "conflict",
        "herd-reviewer-xhigh": "missing",
      });
      assert.equal(yield* fs.readFileString(notes), "Mine.\n");
      assert.deepEqual(yield* fs.readDirectory(implement), ["notes.md"]);
      assert.isFalse(yield* fs.exists(path.join(claude, "skills", "coordinate")));
      assert.isTrue(yield* fs.exists(ownSkill));
      assert.isTrue(yield* fs.exists(ownAgent));
    }),
  ),
);

it.effect("rewrites an out-of-date copy on refresh and installs nothing new", () =>
  withScratchHome((home) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const skills = yield* PlaybookSkills.PlaybookSkills;
      const settings = yield* ServerSettingsService;
      const skillsDirectory = path.join(home, ".gemini", "config", "skills");
      const skillPath = path.join(skillsDirectory, "implement", "SKILL.md");
      yield* fs.makeDirectory(path.join(home, ".gemini"), { recursive: true });
      yield* settings.updateSettings({
        worktreeWorkflowEnabled: true,
        playbooks: { clean: { enabled: false } },
      });

      yield* skills.install;
      assert.deepEqual(yield* skills.inspect(skillPath), { playbook: "implement", current: true });

      yield* settings.updateSettings({
        playbooks: { reviewers: [{ provider: null, model: null }], clean: { enabled: true } },
      });
      // Until the refresh lands, dispatch sees the copy as out of date and expands inline.
      assert.deepEqual(yield* skills.inspect(skillPath), { playbook: "implement", current: false });

      yield* skills.refresh;
      assert.deepEqual(yield* skills.inspect(skillPath), { playbook: "implement", current: true });
      assert.include(yield* fs.readFileString(skillPath), "Apply slot 1 to the first reviewer");
      assert.isFalse(yield* fs.exists(path.join(skillsDirectory, "clean")));
      assert.isUndefined(yield* skills.inspect(path.join(home, "missing", "SKILL.md")));
    }),
  ),
);
