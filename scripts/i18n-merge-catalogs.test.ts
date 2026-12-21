// oxlint-disable effecttsgo/node-builtin-import -- Fixture tests spawn real git and node subprocesses in temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  MERGE_DRIVER_COMMAND,
  MERGE_DRIVER_NAME,
  deepJsonEqual,
  formatMissingTranslationsReport,
  installMergeDriver,
  mergeCatalogDriverFiles,
  mergeCatalogForDriver,
  mergeCatalogForLocale,
  parseCatalogJson,
  rebuildCatalogs,
  serializeCatalog,
  type Catalog,
} from "./i18n-merge-catalogs.ts";

// Isolate fixture git repos from user global config such as merge.ff=only or commit.gpgsign.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-i18n-merge-catalogs-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));

const fixtureGitConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
  "commit.gpgsign": "false",
  "core.hooksPath": "",
  "init.defaultBranch": "main",
};

const nodeBinDir = NodePath.dirname(process.execPath);
const basePathEnv = process.env.PATH
  ? `${nodeBinDir}${NodePath.delimiter}${process.env.PATH}`
  : nodeBinDir;

const gitEnv: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith("GIT_"),
    ),
  ),
  PATH: basePathEnv,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureGitConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureGitConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

const FAKE_GT_SCRIPT = `
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const isCheck = process.argv.includes("--check");
const skipped = process.env.FAKE_GT_SKIPPED === "1";
if (skipped && isCheck) {
  console.error("Some source files could not be parsed, so the translation files could not be checked against them");
  process.exit(1);
}
if (skipped) {
  console.warn("Some source files could not be parsed, so their messages were not found");
}

const cwd = process.cwd();
const config = JSON.parse(fs.readFileSync(path.join(cwd, "gt.config.json"), "utf8"));
const template = config.files.gt.output;
const allLocales = [config.defaultLocale, ...config.locales];
const savedByLocale = new Map();

for (const locale of allLocales) {
  const filePath = path.join(cwd, template.replaceAll("[locale]", locale));
  if (!fs.existsSync(filePath)) continue;
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error("Invalid catalog JSON object: " + filePath);
    process.exit(1);
  }
  savedByLocale.set(locale, parsed);
}

if (process.env.FAKE_GT_FAIL === "1") {
  console.error("Simulated gt generate failure");
  process.exit(2);
}

const allSourceKeys = JSON.parse(fs.readFileSync(path.join(cwd, "src/source-keys.json"), "utf8"));
const scannedKeys = skipped
  ? Object.fromEntries(Object.entries(allSourceKeys).filter(([key]) => !key.startsWith("skipped")))
  : allSourceKeys;
const savedDefault = savedByLocale.get(config.defaultLocale);
const nextDefault = skipped && savedDefault ? { ...savedDefault, ...scannedKeys } : scannedKeys;

if (isCheck) {
  if (!isDeepStrictEqual(savedDefault, nextDefault)) {
    console.error("Translation files are out of date with the source code");
    process.exit(1);
  }
  process.exit(0);
}

// Mirror real gt generate: skip writing en.json when isDeepStrictEqual ignores key-order drift.
const defaultPath = path.join(cwd, template.replaceAll("[locale]", config.defaultLocale));
if (!isDeepStrictEqual(savedDefault, nextDefault)) {
  fs.mkdirSync(path.dirname(defaultPath), { recursive: true });
  fs.writeFileSync(defaultPath, JSON.stringify(nextDefault, null, 2) + "\\n");
}

// Real gt generate seeds missing keys with English; writing English seeds here verifies
// rebuildCatalogs overwrites locale catalogs with merged translations and never leaves seeds.
for (const locale of config.locales) {
  const localePath = path.join(cwd, template.replaceAll("[locale]", locale));
  fs.mkdirSync(path.dirname(localePath), { recursive: true });
  fs.writeFileSync(localePath, JSON.stringify(nextDefault, null, 2) + "\\n");
}
`;

function createFixtureRepo(options?: {
  readonly apps?: ReadonlyArray<string>;
  readonly locales?: ReadonlyArray<string>;
  readonly withFakeVp?: boolean;
}) {
  const apps = options?.apps ?? ["apps/web"];
  const locales = options?.locales ?? ["de", "es"];
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-i18n-merge-fixture-")),
  );

  const write = (relativePath: string, content: string) => {
    const fullPath = NodePath.join(root, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
    NodeFS.writeFileSync(fullPath, content);
  };

  const read = (relativePath: string) =>
    NodeFS.readFileSync(NodePath.join(root, relativePath), "utf8");

  const readJson = (relativePath: string) => JSON.parse(read(relativePath)) as Catalog;

  const writeJson = (relativePath: string, value: unknown) =>
    write(relativePath, `${JSON.stringify(value, null, 2)}\n`);

  const git = (args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: gitEnv,
    });

  const gitOk = (...args: Array<string>) => {
    const result = git(args);
    assert.strictEqual(
      result.status,
      0,
      `git ${args.join(" ")} failed (error=${result.error?.message ?? "none"}):\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
    return result.stdout.trim();
  };

  const runCli = (args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(root, "scripts/i18n-merge-catalogs.ts"), ...args],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...gitEnv, ...extraEnv },
      },
    );

  write(".gitignore", "node_modules/\napps/*/node_modules/\nvp-calls.json\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write(".gitattributes", "apps/*/src/i18n/translations/*.json merge=i18n-catalog\n");
  write(
    "scripts/i18n-merge-catalogs.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "i18n-merge-catalogs.ts"), "utf8"),
  );

  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }

  for (const app of apps) {
    writeJson(`${app}/gt.config.json`, {
      defaultLocale: "en",
      locales: [...locales],
      src: ["src/**/*.ts"],
      files: {
        gt: {
          output: "src/i18n/translations/[locale].json",
        },
      },
    });
    write(`${app}/node_modules/gt/package.json`, JSON.stringify({ type: "module" }));
    write(`${app}/node_modules/gt/bin/main.js`, FAKE_GT_SCRIPT);
  }

  if (options?.withFakeVp) {
    writeJson("node_modules/vite-plus/package.json", {
      name: "vite-plus",
      type: "module",
      exports: {
        "./bin": { import: "./dist/bin.js" },
      },
    });
    write(
      "node_modules/vite-plus/dist/bin.js",
      `import fs from "node:fs";\n` +
        `import path from "node:path";\n` +
        `const args = process.argv.slice(2);\n` +
        `fs.writeFileSync(path.join(process.cwd(), "vp-calls.json"), JSON.stringify(args));\n` +
        `if (args[0] === "fmt") {\n` +
        `  for (const file of args.slice(1)) {\n` +
        `    const full = path.join(process.cwd(), file);\n` +
        `    const parsed = JSON.parse(fs.readFileSync(full, "utf8"));\n` +
        `    fs.writeFileSync(full, JSON.stringify(parsed, null, 2) + "\\n");\n` +
        `  }\n` +
        `}\n`,
    );
  }

  gitOk("init");

  return {
    root,
    write,
    read,
    readJson,
    writeJson,
    git,
    gitOk,
    runCli,
    commitAll(message: string) {
      gitOk("add", "-A");
      gitOk("commit", "-m", message);
      return gitOk("rev-parse", "HEAD");
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("i18n-merge-catalogs", () => {
  describe("pure merge rules", () => {
    it("compares nested GT catalog values regardless of object key order", () => {
      assert.isTrue(
        deepJsonEqual(["Version ", ["version"], " ready"], ["Version ", ["version"], " ready"]),
      );
      assert.isTrue(
        deepJsonEqual(
          [["count", "plural", { one: [["count"], " file"], other: [["count"], " files"] }]],
          [["count", "plural", { other: [["count"], " files"], one: [["count"], " file"] }]],
        ),
      );
      assert.isFalse(
        deepJsonEqual(
          [["count", "plural", { one: [["count"], " file"], other: [["count"], " files"] }]],
          [["count", "plural", { one: [["count"], " item"], other: [["count"], " files"] }]],
        ),
      );
      assert.isFalse(deepJsonEqual(["a"], { 0: "a" }));
    });

    it("handles reorder on one side and preserves en.json key order", () => {
      const base: Catalog = { k1: "Eins", k2: "Zwei", k3: "Drei" };
      const ours: Catalog = { k1: "Eins", k2: "Zwei", k3: "Drei" };
      const theirs: Catalog = { k3: "Drei", k1: "Eins", k2: "Zwei" };
      const enCatalog: Catalog = { k2: "Two", k3: "Three", k1: "One" };

      const driverMerged = mergeCatalogForDriver(base, ours, theirs);
      assert.deepStrictEqual(Object.keys(driverMerged), ["k1", "k2", "k3"]);
      assert.deepStrictEqual(driverMerged, { k1: "Eins", k2: "Zwei", k3: "Drei" });

      const { catalog, missingKeys } = mergeCatalogForLocale({ enCatalog, base, ours, theirs });
      assert.deepStrictEqual(missingKeys, []);
      assert.deepStrictEqual(Object.keys(catalog), ["k2", "k3", "k1"]);
      assert.deepStrictEqual(catalog, { k2: "Zwei", k3: "Drei", k1: "Eins" });
    });

    it("keeps new keys from both fork and upstream in en.json order", () => {
      const base: Catalog = { shared: "Gemeinsam" };
      const ours: Catalog = { shared: "Gemeinsam", forkOnly: "Fork-Einstellung" };
      const theirs: Catalog = { upstreamOnly: "Upstream-Einstellung", shared: "Gemeinsam" };
      const enCatalog: Catalog = {
        upstreamOnly: "Upstream setting",
        shared: "Shared",
        forkOnly: "Fork setting",
      };

      const { catalog, missingKeys } = mergeCatalogForLocale({ enCatalog, base, ours, theirs });
      assert.deepStrictEqual(missingKeys, []);
      assert.deepStrictEqual(Object.keys(catalog), ["upstreamOnly", "shared", "forkOnly"]);
      assert.deepStrictEqual(catalog, {
        upstreamOnly: "Upstream-Einstellung",
        shared: "Gemeinsam",
        forkOnly: "Fork-Einstellung",
      });
    });

    it("drops an upstream-deleted key when absent from en.json and keeps it from fork when still in en.json", () => {
      const base: Catalog = {
        droppedUpstream: "Veraltet",
        stillUsedInFork: "Fork-Text",
        shared: "Gemeinsam",
      };
      const ours: Catalog = { ...base };
      const theirs: Catalog = { shared: "Gemeinsam" };
      const enCatalog: Catalog = {
        stillUsedInFork: "Fork text",
        shared: "Shared",
      };

      const { catalog, missingKeys } = mergeCatalogForLocale({ enCatalog, base, ours, theirs });
      assert.deepStrictEqual(missingKeys, []);
      assert.deepStrictEqual(Object.keys(catalog), ["stillUsedInFork", "shared"]);
      assert.deepStrictEqual(catalog, {
        stillUsedInFork: "Fork-Text",
        shared: "Gemeinsam",
      });
    });

    it("takes upstream updates, preserves fork edits and both-side edits, and takes theirs on 2-way merge", () => {
      const base: Catalog = {
        upstreamEdited: "Alt",
        upstreamEditedPlural: [
          ["count", "plural", { one: [["count"], " Datei"], other: [["count"], " Dateien"] }],
        ],
        forkEdited: "Alt",
        bothEdited: "Alt",
      };
      const ours: Catalog = {
        upstreamEdited: "Alt",
        upstreamEditedPlural: [
          ["count", "plural", { other: [["count"], " Dateien"], one: [["count"], " Datei"] }],
        ],
        forkEdited: "Fork-Neu",
        bothEdited: "Fork-Konflikt",
        bothAdded: "Fork-Add",
      };
      const theirs: Catalog = {
        upstreamEdited: "Upstream-Neu",
        upstreamEditedPlural: [
          ["count", "plural", { one: [["count"], " Eintrag"], other: [["count"], " Einträge"] }],
        ],
        forkEdited: "Alt",
        bothEdited: "Upstream-Konflikt",
        bothAdded: "Upstream-Add",
      };
      const enCatalog: Catalog = {
        upstreamEdited: "Old",
        upstreamEditedPlural: [
          ["count", "plural", { one: [["count"], " entry"], other: [["count"], " entries"] }],
        ],
        forkEdited: "Old",
        bothEdited: "Old",
        bothAdded: "Added",
      };

      const threeWay = mergeCatalogForLocale({ enCatalog, base, ours, theirs });
      assert.deepStrictEqual(threeWay.missingKeys, []);
      assert.deepStrictEqual(threeWay.catalog, {
        upstreamEdited: "Upstream-Neu",
        upstreamEditedPlural: [
          ["count", "plural", { one: [["count"], " Eintrag"], other: [["count"], " Einträge"] }],
        ],
        forkEdited: "Fork-Neu",
        bothEdited: "Fork-Konflikt",
        bothAdded: "Fork-Add",
      });

      const twoWay = mergeCatalogForLocale({ enCatalog, base: undefined, ours, theirs });
      assert.strictEqual(twoWay.catalog.forkEdited, "Alt");
      assert.strictEqual(twoWay.catalog.bothEdited, "Upstream-Konflikt");
      assert.strictEqual(twoWay.catalog.bothAdded, "Upstream-Add");
    });

    it("records missing translations without seeding English into the locale catalog", () => {
      const enCatalog: Catalog = {
        ok: "OK",
        missingKey: ["Hello ", ["name"]],
      };
      const { catalog, missingKeys } = mergeCatalogForLocale({
        enCatalog,
        base: { ok: "OK" },
        ours: { ok: "OK" },
        theirs: { ok: "OK" },
      });

      assert.deepStrictEqual(catalog, { ok: "OK" });
      assert.isFalse(Object.hasOwn(catalog, "missingKey"));
      assert.deepStrictEqual(missingKeys, ["missingKey"]);

      const report = formatMissingTranslationsReport([
        {
          app: "apps/web",
          locale: "de",
          key: "missingKey",
          english: enCatalog.missingKey,
        },
      ]);
      assert.include(report, "apps/web (de): 1 missing");
      assert.include(report, 'missingKey: ["Hello ",["name"]]');
    });
  });

  it.layer(NodeServices.layer)("driver and JSON parsing", (it) => {
    it.effect("treats empty JSON as empty catalog and rejects invalid or non-object JSON", () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* parseCatalogJson("", "empty.json"), {});
        assert.deepStrictEqual(yield* parseCatalogJson("   \n", "blank.json"), {});

        const invalidExit = yield* Effect.exit(parseCatalogJson("{bad", "broken.json"));
        assert.isTrue(Exit.isFailure(invalidExit));

        const arrayExit = yield* Effect.exit(parseCatalogJson('["a"]', "array.json"));
        assert.isTrue(Exit.isFailure(arrayExit));

        const nullExit = yield* Effect.exit(parseCatalogJson("null", "null.json"));
        assert.isTrue(Exit.isFailure(nullExit));
      }),
    );

    it.effect("merges driver temp files in ours-then-theirs order and handles missing base", () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-i18n-driver-unit-"));
        try {
          const baseFile = NodePath.join(tempDir, "missing-base.json");
          const oursFile = NodePath.join(tempDir, "ours.json");
          const theirsFile = NodePath.join(tempDir, "theirs.json");
          NodeFS.writeFileSync(oursFile, serializeCatalog({ k1: "Fork 1", k2: "Fork 2" }));
          NodeFS.writeFileSync(theirsFile, serializeCatalog({ k3: "Up 3", k2: "Up 2" }));

          const merged = yield* mergeCatalogDriverFiles({
            baseFile,
            oursFile,
            theirsFile,
            catalogPath: "apps/web/src/i18n/translations/de.json",
          });

          assert.deepStrictEqual(Object.keys(merged), ["k1", "k2", "k3"]);
          assert.deepStrictEqual(merged, { k1: "Fork 1", k2: "Fork 2", k3: "Up 3" });
          assert.strictEqual(
            NodeFS.readFileSync(oursFile, "utf8"),
            `${JSON.stringify({ k1: "Fork 1", k2: "Fork 2", k3: "Up 3" }, null, 2)}\n`,
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
    );
  });

  describe("end-to-end git merge driver", () => {
    it("installs local git config and merges reordered and diverged catalogs without conflict markers", () => {
      using repo = createFixtureRepo({ apps: ["apps/web"], locales: ["de"] });

      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        a: "A-base",
        b: "B-base",
        c: "C-base",
      });
      repo.commitAll("base");

      // Upstream branch reorders keys, edits b, deletes c, and adds u.
      repo.gitOk("checkout", "-b", "upstream");
      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        u: "U-upstream",
        b: "B-upstream",
        a: "A-base",
      });
      repo.commitAll("upstream");

      // Fork branch edits a and adds f.
      repo.gitOk("checkout", "main");
      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        a: "A-fork",
        b: "B-base",
        c: "C-base",
        f: "F-fork",
      });
      repo.commitAll("fork");

      const install = repo.runCli(["--install-driver"]);
      assert.strictEqual(install.status, 0, install.stdout + install.stderr);
      assert.strictEqual(
        repo.gitOk("config", "--local", "--get", "merge.i18n-catalog.name"),
        MERGE_DRIVER_NAME,
      );
      assert.strictEqual(
        repo.gitOk("config", "--local", "--get", "merge.i18n-catalog.driver"),
        MERGE_DRIVER_COMMAND,
      );

      const merge = repo.git(["merge", "--no-edit", "upstream"]);
      assert.strictEqual(merge.status, 0, merge.stdout + merge.stderr);

      const raw = repo.read("apps/web/src/i18n/translations/de.json");
      assert.notInclude(raw, "<<<<<<<");
      assert.notInclude(raw, "=======");
      assert.notInclude(raw, ">>>>>>>");

      const merged = JSON.parse(raw) as Catalog;
      assert.deepStrictEqual(Object.keys(merged), ["a", "b", "c", "f", "u"]);
      assert.deepStrictEqual(merged, {
        a: "A-fork",
        b: "B-upstream",
        c: "C-base",
        f: "F-fork",
        u: "U-upstream",
      });
    });

    it("falls back to normal git merge when .gitattributes is present without installing the driver", () => {
      using repo = createFixtureRepo({ apps: ["apps/web"], locales: ["de"] });

      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        a: "A",
        b: "B",
        c: "C",
        d: "D",
        e: "E",
        f: "F",
      });
      repo.commitAll("base");

      // Non-overlapping edit on upstream merges cleanly via git's built-in text merge.
      repo.gitOk("checkout", "-b", "upstream-clean");
      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        a: "A",
        b: "B",
        c: "C",
        d: "D",
        e: "E",
        f: "F-upstream",
      });
      repo.commitAll("upstream clean");

      repo.gitOk("checkout", "main");
      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        a: "A-fork",
        b: "B",
        c: "C",
        d: "D",
        e: "E",
        f: "F",
      });
      repo.commitAll("fork");

      const cleanMerge = repo.git(["merge", "--no-edit", "upstream-clean"]);
      assert.strictEqual(cleanMerge.status, 0, cleanMerge.stdout + cleanMerge.stderr);
      assert.deepStrictEqual(repo.readJson("apps/web/src/i18n/translations/de.json"), {
        a: "A-fork",
        b: "B",
        c: "C",
        d: "D",
        e: "E",
        f: "F-upstream",
      });
    });

    it("preserves single-line array formatting and 3-way deletions on clean merges with driver installed", () => {
      using repo = createFixtureRepo({ apps: ["apps/web"], locales: ["de"] });

      repo.write(
        "apps/web/src/i18n/translations/de.json",
        '{\n  "a": "A",\n  "b": ["Version ", ["version"]],\n  "c": "C",\n  "d": "D",\n  "e": "E",\n  "f": "F",\n  "g": "G"\n}\n',
      );
      repo.commitAll("base");

      repo.gitOk("checkout", "-b", "upstream");
      repo.write(
        "apps/web/src/i18n/translations/de.json",
        '{\n  "a": "A",\n  "b": ["Version ", ["version"]],\n  "c": "C",\n  "d": "D",\n  "e": "E",\n  "f": "F",\n  "g": "G-upstream"\n}\n',
      );
      repo.commitAll("upstream");

      repo.gitOk("checkout", "main");
      repo.write(
        "apps/web/src/i18n/translations/de.json",
        '{\n  "b": ["Version ", ["version"]],\n  "c": "C",\n  "d": "D",\n  "e": "E",\n  "f": "F",\n  "g": "G"\n}\n',
      );
      repo.commitAll("fork");

      assert.strictEqual(repo.runCli(["--install-driver"]).status, 0);
      const merge = repo.git(["merge", "--no-edit", "upstream"]);
      assert.strictEqual(merge.status, 0, merge.stdout + merge.stderr);

      const raw = repo.read("apps/web/src/i18n/translations/de.json");
      assert.include(raw, '  "b": ["Version ", ["version"]],');
      const parsed = JSON.parse(raw) as Catalog;
      assert.isFalse(Object.hasOwn(parsed, "a"));
      assert.strictEqual(parsed.g, "G-upstream");
    });

    it("falls back to git merge-file with conflict markers when node_modules is missing", () => {
      using repo = createFixtureRepo({ apps: ["apps/web"], locales: ["de"] });

      repo.writeJson("apps/web/src/i18n/translations/de.json", { a: "base", b: "B" });
      repo.commitAll("base");

      repo.gitOk("checkout", "-b", "upstream");
      repo.writeJson("apps/web/src/i18n/translations/de.json", { b: "B", a: "upstream" });
      repo.commitAll("upstream");

      repo.gitOk("checkout", "main");
      repo.writeJson("apps/web/src/i18n/translations/de.json", { a: "fork", b: "B" });
      repo.commitAll("fork");

      assert.strictEqual(repo.runCli(["--install-driver"]).status, 0);
      NodeFS.rmSync(NodePath.join(repo.root, "node_modules"), { recursive: true, force: true });

      const merge = repo.git(["merge", "--no-edit", "upstream"]);
      assert.notStrictEqual(merge.status, 0);
      const raw = repo.read("apps/web/src/i18n/translations/de.json");
      assert.include(raw, "<<<<<<<");
      assert.include(raw, ">>>>>>>");
    });

    it("fails non-zero with a clear message when --driver receives invalid or non-object JSON", () => {
      using repo = createFixtureRepo({ apps: ["apps/web"], locales: ["de"] });
      const baseFile = NodePath.join(repo.root, "base.json");
      const oursFile = NodePath.join(repo.root, "ours.json");
      const theirsFile = NodePath.join(repo.root, "theirs.json");

      NodeFS.writeFileSync(baseFile, "{}\n");
      NodeFS.writeFileSync(oursFile, "{broken json");
      NodeFS.writeFileSync(theirsFile, '{"a":"A"}\n');

      const invalidResult = repo.runCli([
        "--driver",
        baseFile,
        oursFile,
        theirsFile,
        "apps/web/src/i18n/translations/de.json",
      ]);
      assert.strictEqual(invalidResult.status, 1);
      assert.include(invalidResult.stderr, "Invalid catalog JSON");
      assert.strictEqual(NodeFS.readFileSync(oursFile, "utf8"), "{broken json");

      NodeFS.writeFileSync(oursFile, '["not","an","object"]\n');
      const nonObjectResult = repo.runCli(["--driver", baseFile, oursFile, theirsFile]);
      assert.strictEqual(nonObjectResult.status, 1);
      assert.include(nonObjectResult.stderr, "expected a JSON object");
    });
  });

  describe("end-to-end rebuildCatalogs and CLI", () => {
    it("rebuilds across explicit refs, MERGE_HEAD, merge commit HEAD^1/HEAD^2, and conflict-marked files", () => {
      using repo = createFixtureRepo({
        apps: ["apps/web", "apps/mobile", "apps/desktop"],
        locales: ["de", "es"],
        withFakeVp: true,
      });

      const writeAppCatalogs = (source: Catalog, de: Catalog, es: Catalog) => {
        for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
          repo.writeJson(`${app}/src/source-keys.json`, source);
          repo.writeJson(`${app}/src/i18n/translations/en.json`, source);
          repo.writeJson(`${app}/src/i18n/translations/de.json`, de);
          repo.writeJson(`${app}/src/i18n/translations/es.json`, es);
        }
      };

      // Base commit
      writeAppCatalogs(
        {
          shared: "Shared",
          upstreamEdited: "Old",
          forkEdited: "Fork old",
          droppedUpstream: "Dropped",
          keptInFork: "Kept in fork",
        },
        {
          shared: "Gemeinsam",
          upstreamEdited: "Alt",
          forkEdited: "Fork alt",
          droppedUpstream: "Entfernt",
          keptInFork: "Im Fork behalten",
        },
        {
          shared: "Compartido",
          upstreamEdited: "Viejo",
          forkEdited: "Fork viejo",
          droppedUpstream: "Eliminado",
          keptInFork: "Mantenido en fork",
        },
      );
      repo.commitAll("base");

      // Upstream branch reorders, edits upstreamEdited, drops droppedUpstream and keptInFork, adds upstreamNew.
      repo.gitOk("checkout", "-b", "upstream");
      writeAppCatalogs(
        {
          upstreamNew: "Upstream new",
          upstreamEdited: "Old",
          forkEdited: "Fork old",
          shared: "Shared",
        },
        {
          upstreamNew: "Upstream neu",
          upstreamEdited: "Upstream aktualisiert",
          forkEdited: "Fork alt",
          shared: "Gemeinsam",
        },
        {
          upstreamNew: "Upstream nuevo",
          upstreamEdited: "Upstream actualizado",
          forkEdited: "Fork viejo",
          shared: "Compartido",
        },
      );
      const upstreamSha = repo.commitAll("upstream");

      // Fork branch edits forkEdited and adds forkNew.
      repo.gitOk("checkout", "main");
      writeAppCatalogs(
        {
          shared: "Shared",
          upstreamEdited: "Old",
          forkEdited: "Fork old",
          droppedUpstream: "Dropped",
          keptInFork: "Kept in fork",
          forkNew: "Fork new",
        },
        {
          shared: "Gemeinsam",
          upstreamEdited: "Alt",
          forkEdited: "Fork aktualisiert",
          droppedUpstream: "Entfernt",
          keptInFork: "Im Fork behalten",
          forkNew: "Fork neu",
        },
        {
          shared: "Compartido",
          upstreamEdited: "Viejo",
          forkEdited: "Fork actualizado",
          droppedUpstream: "Eliminado",
          keptInFork: "Mantenido en fork",
          forkNew: "Fork nuevo",
        },
      );
      const forkSha = repo.commitAll("fork");

      // Start a merge without driver installed so catalog files get conflict markers.
      const conflictedMerge = repo.git(["merge", "--no-commit", "upstream"]);
      assert.notStrictEqual(conflictedMerge.status, 0);

      // Reject rebuilding while non-catalog source files remain unmerged.
      const unmergedRebuild = repo.runCli([]);
      assert.strictEqual(unmergedRebuild.status, 1);
      assert.include(unmergedRebuild.stderr, "Resolve non-catalog merge conflicts");

      // Resolve and stage merged source-keys.json: upstream order + keptInFork + forkNew.
      const mergedSource: Catalog = {
        upstreamNew: "Upstream new",
        upstreamEdited: "Old",
        forkEdited: "Fork old",
        shared: "Shared",
        keptInFork: "Kept in fork",
        forkNew: "Fork new",
      };
      for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
        repo.writeJson(`${app}/src/source-keys.json`, mergedSource);
        repo.gitOk("add", `${app}/src/source-keys.json`);
      }

      // First verify that when gt generate fails, conflict-marked and readable catalogs are restored.
      const brokenEnBefore = repo.read("apps/web/src/i18n/translations/en.json");
      const brokenDeBefore = repo.read("apps/web/src/i18n/translations/de.json");
      assert.include(brokenEnBefore, "<<<<<<<");
      assert.include(brokenDeBefore, "<<<<<<<");
      const failedRebuild = repo.runCli([], { FAKE_GT_FAIL: "1" });
      assert.strictEqual(failedRebuild.status, 1);
      assert.strictEqual(repo.read("apps/web/src/i18n/translations/en.json"), brokenEnBefore);
      assert.strictEqual(repo.read("apps/web/src/i18n/translations/de.json"), brokenDeBefore);

      // Now run standalone rebuild during active merge (auto-detects HEAD and MERGE_HEAD).
      const activeMergeRebuild = repo.runCli([]);
      assert.strictEqual(
        activeMergeRebuild.status,
        0,
        activeMergeRebuild.stdout + activeMergeRebuild.stderr,
      );
      assert.include(activeMergeRebuild.stdout, "formatted with vp fmt");

      const expectedDeOrder = [
        "upstreamNew",
        "upstreamEdited",
        "forkEdited",
        "shared",
        "keptInFork",
        "forkNew",
      ];
      const expectedDe: Catalog = {
        upstreamNew: "Upstream neu",
        upstreamEdited: "Upstream aktualisiert",
        forkEdited: "Fork aktualisiert",
        shared: "Gemeinsam",
        keptInFork: "Im Fork behalten",
        forkNew: "Fork neu",
      };

      const webDe = repo.readJson("apps/web/src/i18n/translations/de.json");
      assert.deepStrictEqual(Object.keys(webDe), expectedDeOrder);
      assert.deepStrictEqual(webDe, expectedDe);
      assert.isFalse(Object.hasOwn(webDe, "droppedUpstream"));

      const vpArgs = JSON.parse(repo.read("vp-calls.json")) as Array<string>;
      assert.strictEqual(vpArgs[0], "fmt");
      assert.include(vpArgs, "apps/web/src/i18n/translations/en.json");
      assert.include(vpArgs, "apps/web/src/i18n/translations/de.json");

      // Commit the merge and verify post-commit auto-detection via HEAD^1 and HEAD^2 with --no-format.
      repo.commitAll("merge upstream");
      NodeFS.rmSync(NodePath.join(repo.root, "vp-calls.json"), { force: true });
      const postCommitRebuild = repo.runCli(["--no-format"]);
      assert.strictEqual(
        postCommitRebuild.status,
        0,
        postCommitRebuild.stdout + postCommitRebuild.stderr,
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(repo.root, "vp-calls.json")));
      assert.deepStrictEqual(
        repo.readJson("apps/desktop/src/i18n/translations/de.json"),
        expectedDe,
      );

      // Verify explicit --ours and --theirs works too, and partial flags fail clearly.
      const explicitRebuild = repo.runCli([
        "--ours",
        forkSha,
        "--theirs",
        upstreamSha,
        "--no-format",
      ]);
      assert.strictEqual(
        explicitRebuild.status,
        0,
        explicitRebuild.stdout + explicitRebuild.stderr,
      );

      const partialRefError = repo.runCli(["--ours", forkSha]);
      assert.strictEqual(partialRefError.status, 1);
      assert.include(partialRefError.stderr, "--ours");
      assert.include(partialRefError.stderr, "--theirs");
    });

    it("prints missing keys grouped by app and locale and exits non-zero when translations are missing", () => {
      using repo = createFixtureRepo({
        apps: ["apps/web", "apps/mobile", "apps/desktop"],
        locales: ["de", "es"],
      });

      for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
        repo.writeJson(`${app}/src/source-keys.json`, { ok: "OK" });
        repo.writeJson(`${app}/src/i18n/translations/en.json`, { ok: "OK" });
        repo.writeJson(`${app}/src/i18n/translations/de.json`, { ok: "OK" });
        repo.writeJson(`${app}/src/i18n/translations/es.json`, { ok: "OK" });
      }
      const oursSha = repo.commitAll("ours");

      // Introduce a brand-new key in source that neither ours nor theirs translated.
      repo.writeJson("apps/web/src/source-keys.json", {
        ok: "OK",
        brandNewKey: ["Version ", ["version"], " ready"],
      });

      const result = repo.runCli(["--ours", oursSha, "--theirs", oursSha]);
      assert.strictEqual(result.status, 1, result.stdout + result.stderr);
      assert.include(result.stderr, "apps/web (de): 1 missing");
      assert.include(result.stderr, "apps/web (es): 1 missing");
      assert.include(result.stderr, 'brandNewKey: ["Version ",["version"]," ready"]');

      const webDe = repo.readJson("apps/web/src/i18n/translations/de.json");
      assert.deepStrictEqual(webDe, { ok: "OK" });
      assert.isFalse(Object.hasOwn(webDe, "brandNewKey"));
      assert.include(result.stderr, "local Vite+ binary not found");

      // Translating missing keys into the working tree and rerunning preserves them.
      repo.writeJson("apps/web/src/i18n/translations/de.json", {
        ok: "OK",
        brandNewKey: ["Version ", ["version"], " bereit"],
      });
      repo.writeJson("apps/web/src/i18n/translations/es.json", {
        ok: "OK",
        brandNewKey: ["Versión ", ["version"], " lista"],
      });
      const rerun = repo.runCli(["--ours", oursSha, "--theirs", oursSha, "--no-format"]);
      assert.strictEqual(rerun.status, 0, rerun.stdout + rerun.stderr);
      assert.deepStrictEqual(repo.readJson("apps/web/src/i18n/translations/de.json"), {
        ok: "OK",
        brandNewKey: ["Version ", ["version"], " bereit"],
      });
    });

    it("rewrites reversed en.json into canonical order and rejects skipped source files with full restore", () => {
      using repo = createFixtureRepo({
        apps: ["apps/web", "apps/mobile", "apps/desktop"],
        locales: ["de"],
      });

      for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
        repo.writeJson(`${app}/src/source-keys.json`, { first: "First", skippedKey: "Second" });
        repo.writeJson(`${app}/src/i18n/translations/en.json`, {
          first: "First",
          skippedKey: "Second",
        });
        repo.writeJson(`${app}/src/i18n/translations/de.json`, {
          first: "Erste",
          skippedKey: "Zweite",
        });
      }
      const baseSha = repo.commitAll("base");

      // Reverse en.json while keeping identical keys/values (gt generate skips via isDeepStrictEqual unless removed).
      repo.writeJson("apps/web/src/i18n/translations/en.json", {
        skippedKey: "Second",
        first: "First",
      });
      const deBefore = repo.read("apps/web/src/i18n/translations/de.json");
      const enBefore = repo.read("apps/web/src/i18n/translations/en.json");

      // When gt generate exits 0 after skipping a source file, --check rejects it and restores every catalog.
      const skippedResult = repo.runCli(["--ours", baseSha, "--theirs", baseSha, "--no-format"], {
        FAKE_GT_SKIPPED: "1",
      });
      assert.strictEqual(skippedResult.status, 1);
      assert.include(skippedResult.stderr, "Some source files could not be parsed");
      assert.strictEqual(repo.read("apps/web/src/i18n/translations/en.json"), enBefore);
      assert.strictEqual(repo.read("apps/web/src/i18n/translations/de.json"), deBefore);

      // Without skipped files, rebuild restores canonical source key order in both en.json and de.json.
      const rebuild = repo.runCli(["--ours", baseSha, "--theirs", baseSha, "--no-format"]);
      assert.strictEqual(rebuild.status, 0, rebuild.stdout + rebuild.stderr);
      assert.deepStrictEqual(Object.keys(repo.readJson("apps/web/src/i18n/translations/en.json")), [
        "first",
        "skippedKey",
      ]);
      assert.deepStrictEqual(Object.keys(repo.readJson("apps/web/src/i18n/translations/de.json")), [
        "first",
        "skippedKey",
      ]);
    });

    it("fails clearly when run outside a merge without explicit refs", () => {
      using repo = createFixtureRepo({
        apps: ["apps/web", "apps/mobile", "apps/desktop"],
        locales: ["de"],
      });
      repo.write("README.md", "hello\n");
      repo.commitAll("initial");

      const result = repo.runCli([]);
      assert.strictEqual(result.status, 1);
      assert.include(result.stderr, "--ours <ref> --theirs <ref>");
    });

    it("falls back to 2-way merge (taking theirs) for unrelated histories with no merge base", () => {
      using repo = createFixtureRepo({
        apps: ["apps/web", "apps/mobile", "apps/desktop"],
        locales: ["de"],
      });

      for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
        repo.writeJson(`${app}/src/source-keys.json`, { title: "Title" });
        repo.writeJson(`${app}/src/i18n/translations/en.json`, { title: "Title" });
        repo.writeJson(`${app}/src/i18n/translations/de.json`, { title: "Titel-Ours" });
      }
      const oursSha = repo.commitAll("ours orphan");

      repo.gitOk("checkout", "--orphan", "unrelated");
      repo.gitOk("rm", "-rf", ".");
      repo.write(".gitignore", "node_modules/\napps/*/node_modules/\n");
      repo.write("package.json", JSON.stringify({ type: "module" }));
      repo.write(
        "scripts/i18n-merge-catalogs.ts",
        NodeFS.readFileSync(NodePath.join(import.meta.dirname, "i18n-merge-catalogs.ts"), "utf8"),
      );
      for (const app of ["apps/web", "apps/mobile", "apps/desktop"]) {
        repo.writeJson(`${app}/gt.config.json`, {
          defaultLocale: "en",
          locales: ["de"],
          src: ["src/**/*.ts"],
          files: { gt: { output: "src/i18n/translations/[locale].json" } },
        });
        repo.writeJson(`${app}/src/source-keys.json`, { title: "Title" });
        repo.writeJson(`${app}/src/i18n/translations/en.json`, { title: "Title" });
        repo.writeJson(`${app}/src/i18n/translations/de.json`, { title: "Titel-Theirs" });
      }
      const theirsSha = repo.commitAll("theirs orphan");

      const result = repo.runCli(["--ours", oursSha, "--theirs", theirsSha, "--no-format"]);
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.deepStrictEqual(repo.readJson("apps/web/src/i18n/translations/de.json"), {
        title: "Titel-Theirs",
      });
    });
  });

  describe("programmatic Effect API", () => {
    it.live("installs driver and rebuilds catalogs via Effect services", () =>
      Effect.gen(function* () {
        using repo = createFixtureRepo({ apps: ["apps/web"], locales: ["de"] });
        repo.writeJson("apps/web/src/source-keys.json", { greeting: "Hello" });
        repo.writeJson("apps/web/src/i18n/translations/en.json", { greeting: "Hello" });
        repo.writeJson("apps/web/src/i18n/translations/de.json", { greeting: "Hallo" });
        const baseSha = repo.commitAll("base");

        yield* installMergeDriver(repo.root);
        assert.strictEqual(
          repo.gitOk("config", "--local", "--get", "merge.i18n-catalog.driver"),
          MERGE_DRIVER_COMMAND,
        );

        const rebuilt = yield* rebuildCatalogs({
          rootDir: repo.root,
          apps: ["apps/web"],
          ours: baseSha,
          theirs: baseSha,
          format: false,
        });
        assert.deepStrictEqual(rebuilt.missing, []);
        assert.isFalse(rebuilt.formatted);
        assert.deepStrictEqual(rebuilt.writtenFiles, [
          "apps/web/src/i18n/translations/en.json",
          "apps/web/src/i18n/translations/de.json",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  });
});
