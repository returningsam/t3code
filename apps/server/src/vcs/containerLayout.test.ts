import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  branchPrefixPaths,
  containerLayoutBranchName,
  isWritableContainerFile,
  legacyWtFileMigration,
  mergeContainerFile,
  normalizeContainerBranchPrefix,
  parseContainerFile,
  parseLegacyWtFile,
  readContainerLayoutState,
  resolveContainerSettings,
  serializeContainerFile,
  updateContainerFile,
  worktreeBranchPrefixes,
} from "./containerLayout.ts";

const legacy = { name: "demo", project: "octo/5" };

describe("parseContainerFile", () => {
  it("drops keys of the wrong type and keeps the rest of the file", () => {
    const json = { containerLayout: "yes", worktreeBranchPrefix: "t3", scripts: [], other: null };
    assert.deepEqual(parseContainerFile(JSON.stringify(json)), {
      status: "json",
      json,
      settings: { worktreeBranchPrefix: "t3" },
    });
    assert.deepEqual(parseContainerFile(null), { status: "missing", json: {}, settings: {} });
    for (const invalid of ["[]", "null", "{", '"t3"']) {
      assert.deepEqual(
        parseContainerFile(invalid),
        { status: "invalid", json: null, settings: {} },
        invalid,
      );
    }
  });

  it("reads comments and trailing commas but won't save over them", () => {
    const file = parseContainerFile('{\n  // off for now\n  "containerLayout": false,\n}\n');
    assert.deepEqual(file, {
      status: "lenient",
      json: { containerLayout: false },
      settings: { containerLayout: false },
    });
    assert.isFalse(isWritableContainerFile(file));
    assert.isTrue(isWritableContainerFile(parseContainerFile("{}")));
  });

  it("reads a legacy .wt file", () => {
    assert.deepEqual(parseLegacyWtFile('[wt]\n\tname = "Newark Arts"\n\tproject = nwk/3\n'), {
      name: "Newark Arts",
      project: "nwk/3",
    });
  });

  it("parses screenshots config leniently without breaking other container keys", () => {
    const valid = parseContainerFile(
      JSON.stringify({
        containerLayout: true,
        projectBoard: "org/4",
        screenshots: {
          devCommand: "pnpm dev --port 3740",
          url: "http://localhost:3740",
          readyPattern: "Ready",
          readyTimeoutMs: 45_000,
          installCommand: "pnpm install",
          lockfiles: ["pnpm-lock.yaml"],
          env: { PORT: "3740" },
          worktreeName: "shots-runner",
          unknownTopKey: 123,
          screens: [
            {
              name: "home",
              path: "/",
              viewport: { width: 1280, height: 800 },
              dpr: 1,
              colorScheme: "dark",
              reducedMotion: "reduce",
              fullPage: false,
              waitForSelector: "main",
              settleMs: 100,
              capMs: 5_000,
              maskSelectors: [".clock"],
              unknownScreenKey: true,
            },
          ],
        },
      }),
    );
    assert.equal(valid.settings.containerLayout, true);
    assert.equal(valid.settings.projectBoard, "org/4");
    assert.equal(valid.settings.screenshots?.devCommand, "pnpm dev --port 3740");
    assert.equal(valid.settings.screenshots?.screens?.[0]?.name, "home");

    const malformed = parseContainerFile(
      JSON.stringify({
        containerLayout: true,
        worktreeBranchPrefix: "t3",
        screenshots: { devCommand: 42, url: null },
      }),
    );
    assert.equal(malformed.settings.containerLayout, true);
    assert.equal(malformed.settings.worktreeBranchPrefix, "t3");
    assert.equal(malformed.settings.screenshots, undefined);

    const partialBadOptional = parseContainerFile(
      JSON.stringify({
        containerLayout: true,
        screenshots: {
          devCommand: "pnpm dev",
          url: "http://localhost:3740",
          readyTimeoutMs: "not-a-number",
          unknownKey: "ignored",
        },
      }),
    );
    assert.equal(partialBadOptional.settings.containerLayout, true);
    assert.equal(partialBadOptional.settings.screenshots?.devCommand, "pnpm dev");
    assert.equal(partialBadOptional.settings.screenshots?.readyTimeoutMs, undefined);
  });
});

describe("resolveContainerSettings", () => {
  it("falls back to a .wt file only while containerLayout is unset", () => {
    assert.deepEqual(resolveContainerSettings({}, null), {
      containerLayout: false,
      branchPrefix: "wt",
      projectBoard: null,
    });
    assert.deepEqual(resolveContainerSettings({ worktreeBranchPrefix: "/t3/" }, legacy), {
      containerLayout: true,
      branchPrefix: "t3",
      projectBoard: "octo/5",
    });
    assert.deepEqual(
      resolveContainerSettings({ containerLayout: false, worktreeBranchPrefix: "a b" }, legacy),
      { containerLayout: false, branchPrefix: "wt", projectBoard: null },
    );
  });
});

describe("legacyWtFileMigration", () => {
  it("adds the .wt file's values to the container file, keeping its other keys", () => {
    assert.deepEqual(legacyWtFileMigration(parseContainerFile(null), legacy), {
      containerLayout: true,
      worktreeBranchPrefix: "wt",
      projectBoard: "octo/5",
    });
    assert.deepEqual(
      legacyWtFileMigration(
        parseContainerFile('{"note":1,"worktreeBranchPrefix":"t3","projectBoard":"a/2"}'),
        legacy,
      ),
      { note: 1, worktreeBranchPrefix: "t3", projectBoard: "a/2", containerLayout: true },
    );
    assert.equal(legacyWtFileMigration(parseContainerFile("{}"), null), null);
    assert.equal(
      legacyWtFileMigration(parseContainerFile('{"containerLayout":false}'), legacy),
      null,
    );
    assert.equal(legacyWtFileMigration(parseContainerFile("[]"), legacy), null);
    assert.equal(legacyWtFileMigration(parseContainerFile("{\n  // note\n}"), legacy), null);
  });

  it("merges changes, where null removes a key", () => {
    assert.deepEqual(
      mergeContainerFile(
        { containerLayout: true, projectBoard: "a/2", note: null },
        { containerLayout: false, projectBoard: null },
      ),
      { containerLayout: false, note: null },
    );
    assert.equal(serializeContainerFile({ a: [1] }), '{\n  "a": [\n    1\n  ]\n}\n');
  });
});

describe("normalizeContainerBranchPrefix", () => {
  it("trims slashes and rejects what can't start a branch name", () => {
    assert.equal(normalizeContainerBranchPrefix(" /t3/team/ "), "t3/team");
    for (const invalid of ["", "/", "a b", "a..b", ".hidden", "x.lock", "a:b"]) {
      assert.equal(normalizeContainerBranchPrefix(invalid), null, invalid);
    }
  });
});

describe("containerLayoutBranchName", () => {
  it("puts new work under the prefix in place of the static naming prefix", () => {
    assert.equal(containerLayoutBranchName("t3", "feat/search"), "t3/feat/search");
    assert.equal(containerLayoutBranchName("t3", "team/search", "team/"), "t3/search");
    assert.equal(containerLayoutBranchName("t3", "t3/search"), "t3/search");
    assert.equal(containerLayoutBranchName("t3", "wt/0123abcd"), "wt/0123abcd");
    assert.equal(containerLayoutBranchName("wt", "feat/0123abcd", "feat"), "wt/0123abcd");
    assert.equal(containerLayoutBranchName("dev", "feat/0123abcd", "feat"), "wt/0123abcd");
    assert.equal(containerLayoutBranchName("wt", "0123abcd"), "0123abcd");
  });

  it("matches the static prefix as generated names carry it", () => {
    assert.equal(containerLayoutBranchName("dev", "My-Team/search", "/My Team/"), "dev/search");
    assert.equal(containerLayoutBranchName("dev", "feat/search", "t3/feat"), "dev/search");
  });
});

describe("branch prefixes", () => {
  it("lists the refs that would block a prefix and the prefixes worktree branches carry", () => {
    assert.deepEqual(branchPrefixPaths("t3/team"), ["t3", "t3/team"]);
    assert.deepEqual(worktreeBranchPrefixes(null), ["wt"]);
    const layout = { container: "/c", mainCheckout: "/c/main", projectBoard: null };
    assert.deepEqual(worktreeBranchPrefixes({ ...layout, branchPrefix: "wt" }), ["wt"]);
    assert.deepEqual(worktreeBranchPrefixes({ ...layout, branchPrefix: "wt/team" }), [
      "wt/team",
      "wt",
    ]);
  });
});

describe("readContainerLayoutState", () => {
  const makeContainer = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const container = yield* fileSystem.makeTempDirectoryScoped({ prefix: "container-layout-" });
    const gitDir = path.join(container, "main", ".git");
    yield* fileSystem.makeDirectory(gitDir, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(container, ".wt"),
      "[wt]\n\tname = demo\n\tproject = octo/5\n",
    );
    const file = path.join(container, "t3.json");
    const read = readContainerLayoutState(fileSystem, path, gitDir);
    const migrate = Effect.flatMap(read, (state) =>
      updateContainerFile(fileSystem, path, container, (current) =>
        legacyWtFileMigration(current, state!.legacy),
      ),
    );
    return { fileSystem, path, container, file, read, migrate };
  });

  it.effect("writes a .wt file's values once and then follows t3.json", () =>
    Effect.gen(function* () {
      const { fileSystem, path, container, file, read, migrate } = yield* makeContainer;
      assert.deepEqual((yield* read)?.layout, {
        container,
        mainCheckout: path.join(container, "main"),
        branchPrefix: "wt",
        projectBoard: "octo/5",
      });
      assert.isTrue(yield* migrate);
      assert.equal(
        yield* fileSystem.readFileString(file),
        '{\n  "containerLayout": true,\n  "worktreeBranchPrefix": "wt",\n  "projectBoard": "octo/5"\n}\n',
      );
      assert.isFalse(yield* migrate);

      yield* updateContainerFile(fileSystem, path, container, (current) =>
        mergeContainerFile(current.json, { containerLayout: false }),
      );
      assert.equal((yield* read)?.layout, null);
      assert.isTrue(yield* fileSystem.exists(path.join(container, ".wt")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never replaces a t3.json that isn't a JSON object", () =>
    Effect.gen(function* () {
      const { fileSystem, file, read, migrate } = yield* makeContainer;
      yield* fileSystem.writeFileString(file, "not json");
      assert.equal((yield* read)?.file?.json, null);
      assert.equal((yield* read)?.layout?.branchPrefix, "wt");
      assert.isFalse(yield* migrate);
      assert.equal(yield* fileSystem.readFileString(file), "not json");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a t3.json with comments as it is", () =>
    Effect.gen(function* () {
      const { fileSystem, path, container, file, read, migrate } = yield* makeContainer;
      const contents = '{\n  // off for now\n  "containerLayout": false,\n}\n';
      yield* fileSystem.writeFileString(file, contents);
      const state = yield* read;
      assert.equal(state?.file?.status, "lenient");
      assert.equal(state?.layout, null);
      assert.isFalse(yield* migrate);
      assert.isFalse(
        yield* updateContainerFile(fileSystem, path, container, (current) =>
          mergeContainerFile(current.json, { containerLayout: true }),
        ),
      );
      assert.equal(yield* fileSystem.readFileString(file), contents);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("writes nothing when a change leaves t3.json the same", () =>
    Effect.gen(function* () {
      const { fileSystem, path, container, file } = yield* makeContainer;
      yield* fileSystem.writeFileString(file, '{"containerLayout":true}');
      assert.isFalse(
        yield* updateContainerFile(fileSystem, path, container, (current) =>
          mergeContainerFile(current.json, { containerLayout: true }),
        ),
      );
      assert.equal(yield* fileSystem.readFileString(file), '{"containerLayout":true}');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("neither reads nor writes through a t3.json symlink", () =>
    Effect.gen(function* () {
      const { fileSystem, path, container, file, read, migrate } = yield* makeContainer;
      const repository = yield* fileSystem.makeTempDirectoryScoped({ prefix: "container-target-" });
      yield* fileSystem.makeDirectory(path.join(repository, ".git"));
      const target = path.join(repository, "t3.json");
      yield* fileSystem.writeFileString(target, '{"containerLayout":false}\n');
      yield* fileSystem.symlink(target, file);

      const state = yield* read;
      assert.equal(state?.file?.status, "symlink");
      // The .wt file still turns the layout on.
      assert.equal(state?.layout?.projectBoard, "octo/5");
      assert.isFalse(yield* migrate);
      assert.isFalse(
        yield* updateContainerFile(fileSystem, path, container, (current) =>
          mergeContainerFile(current.json, { containerLayout: true }),
        ),
      );
      assert.equal(yield* fileSystem.readFileString(target), '{"containerLayout":false}\n');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("can't read or write a t3.json it can't open", () =>
    Effect.gen(function* () {
      const { fileSystem, file, read, migrate } = yield* makeContainer;
      yield* fileSystem.makeDirectory(file);
      const state = yield* read;
      assert.equal(state?.file?.status, "unreadable");
      assert.equal(state?.layout?.projectBoard, "octo/5");
      assert.isFalse(yield* migrate);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only the .wt file of a container inside a Git work tree", () =>
    Effect.gen(function* () {
      const { fileSystem, path, container, file, read, migrate } = yield* makeContainer;
      yield* fileSystem.makeDirectory(path.join(container, ".git"));
      yield* fileSystem.writeFileString(file, '{"containerLayout":false}');
      const state = yield* read;
      assert.isTrue(state?.insideWorkTree);
      assert.equal(state?.file, null);
      assert.equal(state?.layout?.projectBoard, "octo/5");
      assert.isFalse(yield* migrate);
      assert.equal(yield* fileSystem.readFileString(file), '{"containerLayout":false}');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("has no container unless the main checkout's folder is named main", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "container-layout-" });
      const gitDir = path.join(root, "repo", ".git");
      yield* fileSystem.makeDirectory(gitDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(root, "t3.json"), '{"containerLayout":true}');

      const state = yield* readContainerLayoutState(fileSystem, path, gitDir);
      assert.equal(state?.container, null);
      assert.equal(state?.layout, null);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
