#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const I18N_APPS = ["apps/web", "apps/mobile", "apps/desktop"] as const;
export const MERGE_DRIVER_NAME = "Merge GT translation catalogs by key";
// Try git merge-file first so clean merges keep oxfmt layout and 3-way deletions;
// fall back to git merge-file when dependencies or node are absent (e.g. a fresh worktree).
export const MERGE_DRIVER_COMMAND =
  'sh -c \'t="$2.i18n-tmp"; cp "$2" "$t" && git merge-file -q "$t" "$1" "$3" && mv -f "$t" "$2" && exit 0; rm -f "$t"; if [ -f scripts/i18n-merge-catalogs.ts ] && { [ -f scripts/node_modules/effect/package.json ] || [ -f node_modules/effect/package.json ]; } && command -v node >/dev/null 2>&1; then exec node scripts/i18n-merge-catalogs.ts --driver "$1" "$2" "$3" "$4"; fi; exec git merge-file -q -L ours -L base -L theirs "$2" "$1" "$3"\' _ "%O" "%A" "%B" "%P"';

export type Catalog = Readonly<Record<string, unknown>>;

export interface MissingCatalogTranslation {
  readonly app: string;
  readonly locale: string;
  readonly key: string;
  readonly english: unknown;
}

export interface RebuildCatalogsResult {
  readonly oursCommit: string;
  readonly theirsCommit: string;
  readonly baseCommit: string | undefined;
  readonly apps: ReadonlyArray<string>;
  readonly writtenFiles: ReadonlyArray<string>;
  readonly formatted: boolean;
  readonly missing: ReadonlyArray<MissingCatalogTranslation>;
}

const GtConfigSchema = Schema.Struct({
  defaultLocale: Schema.NonEmptyString,
  locales: Schema.Array(Schema.NonEmptyString),
  files: Schema.Struct({
    gt: Schema.Struct({
      output: Schema.NonEmptyString.check(Schema.isPattern(/\[locale\]/)),
    }),
  }),
});

const decodeGtConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(GtConfigSchema));

const VitePlusPackageSchema = Schema.Struct({
  exports: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

const decodeVitePlusPackage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VitePlusPackageSchema),
);

const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export class InvalidCliArgumentsError extends Schema.TaggedError<InvalidCliArgumentsError>()(
  "InvalidCliArgumentsError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class InvalidCatalogJsonError extends Schema.TaggedError<InvalidCatalogJsonError>()(
  "InvalidCatalogJsonError",
  {
    source: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid catalog JSON in ${this.source}: ${this.reason}`;
  }
}

export class InvalidGtConfigError extends Schema.TaggedError<InvalidGtConfigError>()(
  "InvalidGtConfigError",
  {
    configPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read or decode gt.config.json at ${this.configPath}.`;
  }
}

export class CatalogGitError extends Schema.TaggedError<CatalogGitError>()("CatalogGitError", {
  command: Schema.String,
  exitCode: Schema.Int,
  stderr: Schema.String,
}) {
  override get message(): string {
    const detail = this.stderr.trim();
    return detail.length > 0
      ? `git ${this.command} exited with code ${this.exitCode}: ${detail}`
      : `git ${this.command} exited with code ${this.exitCode}.`;
  }
}

export class CatalogToolError extends Schema.TaggedError<CatalogToolError>()("CatalogToolError", {
  tool: Schema.String,
  cwd: Schema.String,
  exitCode: Schema.Int,
  output: Schema.String,
}) {
  override get message(): string {
    const detail = this.output.trim();
    return detail.length > 0
      ? `${this.tool} in ${this.cwd} exited with code ${this.exitCode}:\n${detail}`
      : `${this.tool} in ${this.cwd} exited with code ${this.exitCode}.`;
  }
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isPlainJsonObject(value: unknown): value is Catalog {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepJsonEqual(a[index], b[index])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (typeof a === "object" && typeof b === "object") {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord);
    const bKeys = Object.keys(bRecord);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.hasOwn(bRecord, key)) return false;
      if (!deepJsonEqual(aRecord[key], bRecord[key])) return false;
    }
    return true;
  }
  return false;
}

export const parseCatalogJson = Effect.fn("i18nMergeCatalogs.parseCatalogJson")(function* (
  raw: string,
  source: string,
  options?: { readonly allowEmpty?: boolean },
) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (options?.allowEmpty ?? true) {
      return {} as Catalog;
    }
    return yield* new InvalidCatalogJsonError({
      source,
      reason: "file is empty",
    });
  }
  const parsed = yield* decodeUnknownJson(raw).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidCatalogJsonError({
          source,
          reason: cause.message,
        }),
    ),
  );
  if (!isPlainJsonObject(parsed)) {
    return yield* new InvalidCatalogJsonError({
      source,
      reason: "expected a JSON object",
    });
  }
  return parsed;
});

export function mergeCatalogValue(
  base: Catalog | undefined,
  ours: Catalog,
  theirs: Catalog,
  key: string,
): Option.Option<unknown> {
  const hasOurs = Object.hasOwn(ours, key);
  const hasTheirs = Object.hasOwn(theirs, key);
  if (!hasOurs && !hasTheirs) return Option.none();
  if (!hasOurs) return Option.some(theirs[key]);
  if (!hasTheirs) return Option.some(ours[key]);

  const oursValue = ours[key];
  const theirsValue = theirs[key];
  if (deepJsonEqual(oursValue, theirsValue)) return Option.some(oursValue);

  if (base !== undefined) {
    if (Object.hasOwn(base, key) && deepJsonEqual(oursValue, base[key])) {
      return Option.some(theirsValue);
    }
    return Option.some(oursValue);
  }
  return Option.some(theirsValue);
}

export function mergeCatalogForDriver(base: Catalog, ours: Catalog, theirs: Catalog): Catalog {
  const merged: Record<string, unknown> = {};
  for (const key of Object.keys(ours)) {
    const value = mergeCatalogValue(base, ours, theirs, key);
    if (Option.isSome(value)) {
      setOwnProperty(merged, key, value.value);
    }
  }
  for (const key of Object.keys(theirs)) {
    if (!Object.hasOwn(ours, key)) {
      setOwnProperty(merged, key, theirs[key]);
    }
  }
  return merged;
}

export function mergeCatalogForLocale(input: {
  readonly enCatalog: Catalog;
  readonly base: Catalog | undefined;
  readonly ours: Catalog;
  readonly theirs: Catalog;
  readonly existing?: Catalog | undefined;
}): { readonly catalog: Catalog; readonly missingKeys: ReadonlyArray<string> } {
  const merged: Record<string, unknown> = {};
  const missingKeys: Array<string> = [];
  for (const key of Object.keys(input.enCatalog)) {
    const value = mergeCatalogValue(input.base, input.ours, input.theirs, key);
    if (Option.isSome(value)) {
      setOwnProperty(merged, key, value.value);
    } else if (input.existing !== undefined && Object.hasOwn(input.existing, key)) {
      setOwnProperty(merged, key, input.existing[key]);
    } else {
      missingKeys.push(key);
    }
  }
  return { catalog: merged, missingKeys };
}

export function serializeCatalog(catalog: Catalog): string {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

export function previewCatalogValue(value: unknown, maxLength = 100): string {
  const serialized = JSON.stringify(value) ?? String(value);
  if (serialized.length <= maxLength) return serialized;
  return `${serialized.slice(0, maxLength - 3)}...`;
}

export function formatMissingTranslationsReport(
  missing: ReadonlyArray<MissingCatalogTranslation>,
): string {
  const grouped = new Map<string, Array<MissingCatalogTranslation>>();
  for (const entry of missing) {
    const groupKey = `${entry.app} (${entry.locale})`;
    const list = grouped.get(groupKey);
    if (list) {
      list.push(entry);
    } else {
      grouped.set(groupKey, [entry]);
    }
  }
  const lines = ["Missing translations:"];
  for (const [groupKey, entries] of grouped) {
    lines.push("", `${groupKey}: ${entries.length} missing`);
    for (const entry of entries) {
      lines.push(`  - ${entry.key}: ${previewCatalogValue(entry.english)}`);
    }
  }
  return lines.join("\n");
}

function toPosixRelativePath(app: string, outputTemplate: string, locale: string): string {
  const cleanApp = app.replaceAll("\\", "/").replace(/\/+$/u, "");
  const cleanOutput = outputTemplate
    .replaceAll("[locale]", locale)
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "");
  return `${cleanApp}/${cleanOutput}`;
}

const runProcess = Effect.fn("i18nMergeCatalogs.runProcess")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd }));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  );
});

const runGit = Effect.fn("i18nMergeCatalogs.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  return yield* runProcess("git", ["-c", "core.quotePath=false", ...args], cwd);
});

const runGitChecked = Effect.fn("i18nMergeCatalogs.runGitChecked")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* runGit(cwd, args);
  if (result.exitCode !== 0) {
    return yield* new CatalogGitError({
      command: args.join(" "),
      exitCode: result.exitCode,
      stderr: result.stderr,
    });
  }
  return result.stdout;
});

const resolveRepoRoot = Effect.fn("i18nMergeCatalogs.resolveRepoRoot")(function* (
  rootDir?: string,
) {
  const path = yield* Path.Path;
  if (rootDir !== undefined) {
    return path.resolve(rootDir);
  }
  const cwd = yield* HostProcess.WorkingDirectory;
  const topLevel = yield* runGitChecked(cwd, ["rev-parse", "--show-toplevel"]);
  return path.resolve(topLevel.trim());
});

const readDriverCatalogFile = Effect.fn("i18nMergeCatalogs.readDriverCatalogFile")(function* (
  filePath: string,
  sourceLabel: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(filePath))) {
    return {} as Catalog;
  }
  const raw = yield* fs.readFileString(filePath);
  return yield* parseCatalogJson(raw, sourceLabel);
});

export const installMergeDriver = Effect.fn("i18nMergeCatalogs.installMergeDriver")(function* (
  rootDir?: string,
) {
  const repoRoot = yield* resolveRepoRoot(rootDir);
  yield* runGitChecked(repoRoot, [
    "config",
    "--local",
    "merge.i18n-catalog.name",
    MERGE_DRIVER_NAME,
  ]);
  yield* runGitChecked(repoRoot, [
    "config",
    "--local",
    "merge.i18n-catalog.driver",
    MERGE_DRIVER_COMMAND,
  ]);
  return repoRoot;
});

export const mergeCatalogDriverFiles = Effect.fn("i18nMergeCatalogs.mergeCatalogDriverFiles")(
  function* (input: {
    readonly baseFile: string;
    readonly oursFile: string;
    readonly theirsFile: string;
    readonly catalogPath?: string | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const suffix = input.catalogPath ? ` (${input.catalogPath})` : "";
    const [base, ours, theirs] = yield* Effect.all(
      [
        readDriverCatalogFile(input.baseFile, `${input.baseFile}${suffix}`),
        readDriverCatalogFile(input.oursFile, `${input.oursFile}${suffix}`),
        readDriverCatalogFile(input.theirsFile, `${input.theirsFile}${suffix}`),
      ],
      { concurrency: "unbounded" },
    );
    const merged = mergeCatalogForDriver(base, ours, theirs);
    yield* fs.writeFileString(input.oursFile, serializeCatalog(merged));
    return merged;
  },
);

const verifyCommitOptional = Effect.fn("i18nMergeCatalogs.verifyCommitOptional")(function* (
  repoRoot: string,
  ref: string,
) {
  const result = yield* runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (result.exitCode !== 0) {
    return Option.none<string>();
  }
  return Option.some(result.stdout.trim());
});

const resolveMergeCommits = Effect.fn("i18nMergeCatalogs.resolveMergeCommits")(function* (
  repoRoot: string,
  input: {
    readonly ours?: string | undefined;
    readonly theirs?: string | undefined;
    readonly base?: string | undefined;
  },
) {
  if ((input.ours !== undefined) !== (input.theirs !== undefined)) {
    return yield* new InvalidCliArgumentsError({
      reason: "Pass both --ours <ref> and --theirs <ref>, or omit both to auto-detect.",
    });
  }

  let oursRef: string;
  let theirsRef: string;
  if (input.ours !== undefined && input.theirs !== undefined) {
    oursRef = input.ours;
    theirsRef = input.theirs;
  } else if (Option.isSome(yield* verifyCommitOptional(repoRoot, "MERGE_HEAD"))) {
    oursRef = "HEAD";
    theirsRef = "MERGE_HEAD";
  } else if (Option.isSome(yield* verifyCommitOptional(repoRoot, "HEAD^2"))) {
    oursRef = "HEAD^1";
    theirsRef = "HEAD^2";
  } else {
    return yield* new InvalidCliArgumentsError({
      reason:
        "Could not detect an active merge (MERGE_HEAD) or merge commit (HEAD^2). Pass --ours <ref> --theirs <ref>.",
    });
  }

  const [oursCommit, theirsCommit] = yield* Effect.all(
    [
      runGitChecked(repoRoot, ["rev-parse", "--verify", `${oursRef}^{commit}`]).pipe(
        Effect.map((out) => out.trim()),
      ),
      runGitChecked(repoRoot, ["rev-parse", "--verify", `${theirsRef}^{commit}`]).pipe(
        Effect.map((out) => out.trim()),
      ),
    ],
    { concurrency: 2 },
  );

  let baseCommit: string | undefined;
  if (input.base !== undefined) {
    baseCommit = (yield* runGitChecked(repoRoot, [
      "rev-parse",
      "--verify",
      `${input.base}^{commit}`,
    ])).trim();
  } else {
    const mergeBase = yield* runGit(repoRoot, ["merge-base", oursCommit, theirsCommit]);
    if (mergeBase.exitCode === 0) {
      baseCommit = mergeBase.stdout.trim();
    } else if (mergeBase.exitCode !== 1) {
      return yield* new CatalogGitError({
        command: `merge-base ${oursCommit} ${theirsCommit}`,
        exitCode: mergeBase.exitCode,
        stderr: mergeBase.stderr,
      });
    }
  }

  return { oursCommit, theirsCommit, baseCommit };
});

const readGtConfig = Effect.fn("i18nMergeCatalogs.readGtConfig")(function* (
  repoRoot: string,
  app: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(repoRoot, app, "gt.config.json");
  const raw = yield* fs
    .readFileString(configPath)
    .pipe(Effect.mapError((cause) => new InvalidGtConfigError({ configPath, cause })));
  return yield* decodeGtConfig(raw).pipe(
    Effect.mapError((cause) => new InvalidGtConfigError({ configPath, cause })),
  );
});

const readCatalogAtCommit = Effect.fn("i18nMergeCatalogs.readCatalogAtCommit")(function* (
  repoRoot: string,
  commit: string,
  relativePath: string,
) {
  const spec = `${commit}:${relativePath}`;
  const exists = yield* runGit(repoRoot, ["cat-file", "-e", spec]);
  if (exists.exitCode !== 0) {
    return {} as Catalog;
  }
  const raw = yield* runGitChecked(repoRoot, ["show", spec]);
  return yield* parseCatalogJson(raw, spec);
});

interface CatalogBackup {
  readonly filePath: string;
  readonly bytes: Uint8Array | undefined;
}

const readReadableCatalogFile = Effect.fn("i18nMergeCatalogs.readReadableCatalogFile")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(filePath))) {
    return undefined;
  }
  const bytes = yield* fs.readFile(filePath);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return yield* Effect.try({
    try: () => decoder.decode(bytes),
    catch: () => new InvalidCatalogJsonError({ source: filePath, reason: "invalid UTF-8" }),
  }).pipe(
    Effect.flatMap((text) => parseCatalogJson(text, filePath, { allowEmpty: false })),
    Effect.orElseSucceed(() => undefined),
  );
});

const backupCatalogFiles = Effect.fn("i18nMergeCatalogs.backupCatalogFiles")(function* (
  filePaths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const backups: Array<CatalogBackup> = [];
  for (const filePath of filePaths) {
    const exists = yield* fs.exists(filePath);
    backups.push({
      filePath,
      bytes: exists ? yield* fs.readFile(filePath) : undefined,
    });
  }
  return backups;
});

const restoreCatalogFiles = Effect.fn("i18nMergeCatalogs.restoreCatalogFiles")(function* (
  backups: ReadonlyArray<CatalogBackup>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const backup of backups) {
    if (backup.bytes === undefined) {
      yield* fs.remove(backup.filePath, { force: true });
    } else {
      yield* fs.makeDirectory(path.dirname(backup.filePath), { recursive: true });
      yield* fs.writeFile(backup.filePath, backup.bytes);
    }
  }
});

const assertNoUnmergedNonCatalogFiles = Effect.fn(
  "i18nMergeCatalogs.assertNoUnmergedNonCatalogFiles",
)(function* (repoRoot: string, catalogRelPaths: ReadonlySet<string>) {
  const output = yield* runGitChecked(repoRoot, ["diff", "--name-only", "--diff-filter=U"]);
  const unmerged = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !catalogRelPaths.has(line));
  if (unmerged.length > 0) {
    const list = unmerged.map((file) => `  - ${file}`).join("\n");
    return yield* new InvalidCliArgumentsError({
      reason: `Resolve non-catalog merge conflicts before rebuilding i18n catalogs:\n${list}`,
    });
  }
});

// Remove en.json so gt generate rewrites it in canonical source-walk order instead of
// skipping via isDeepStrictEqual, and run --check to reject skipped unparseable source files.
const runGtGenerate = Effect.fn("i18nMergeCatalogs.runGtGenerate")(function* (
  appDir: string,
  defaultAbsPath: string,
  localeAbsPaths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const execPath = yield* HostProcess.ExecutablePath;

  yield* fs.remove(defaultAbsPath, { force: true });
  for (const filePath of localeAbsPaths) {
    const readable = yield* readReadableCatalogFile(filePath);
    if (readable === undefined) {
      yield* fs.remove(filePath, { force: true });
    }
  }

  const generateResult = yield* runProcess(
    execPath,
    ["node_modules/gt/bin/main.js", "generate"],
    appDir,
  );
  if (generateResult.exitCode !== 0) {
    return yield* new CatalogToolError({
      tool: "gt generate",
      cwd: appDir,
      exitCode: generateResult.exitCode,
      output: `${generateResult.stdout}${generateResult.stderr}`,
    });
  }

  const checkResult = yield* runProcess(
    execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    appDir,
  );
  if (checkResult.exitCode !== 0) {
    return yield* new CatalogToolError({
      tool: "gt generate --check",
      cwd: appDir,
      exitCode: checkResult.exitCode,
      output: `${checkResult.stdout}${checkResult.stderr}`,
    });
  }
});

const resolveLocalVitePlusCommand = Effect.fn("i18nMergeCatalogs.resolveLocalVitePlusCommand")(
  function* (rootDir: string, args: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const execPath = yield* HostProcess.ExecutablePath;

    // Invoke Vite+'s JS entry with Node on every platform so Windows avoids .cmd shims
    // and POSIX avoids requiring node or vp on PATH.
    const packageJsonPath = path.join(rootDir, "node_modules/vite-plus/package.json");
    if (!(yield* fs.exists(packageJsonPath))) {
      return Option.none<readonly [string, ReadonlyArray<string>]>();
    }
    const pkg = yield* fs
      .readFileString(packageJsonPath)
      .pipe(Effect.flatMap(decodeVitePlusPackage), Effect.option);
    const binExport = Option.isSome(pkg) ? pkg.value.exports?.["./bin"] : undefined;
    const relativeBin =
      typeof binExport === "string"
        ? binExport
        : isPlainJsonObject(binExport)
          ? (binExport.import ?? binExport.default)
          : undefined;
    const binPath =
      typeof relativeBin === "string"
        ? path.resolve(path.dirname(packageJsonPath), relativeBin)
        : path.join(rootDir, "node_modules/vite-plus/dist/bin.js");
    if (!(yield* fs.exists(binPath))) {
      return Option.none<readonly [string, ReadonlyArray<string>]>();
    }
    return Option.some([execPath, [binPath, ...args]] as const);
  },
);

const formatCatalogFiles = Effect.fn("i18nMergeCatalogs.formatCatalogFiles")(function* (
  repoRoot: string,
  relativeFiles: ReadonlyArray<string>,
) {
  if (relativeFiles.length === 0) return false;
  const resolved = yield* resolveLocalVitePlusCommand(repoRoot, ["fmt", ...relativeFiles]);
  if (Option.isNone(resolved)) return false;
  const [command, args] = resolved.value;
  const result = yield* runProcess(command, args, repoRoot);
  if (result.exitCode !== 0) {
    return yield* new CatalogToolError({
      tool: "vp fmt",
      cwd: repoRoot,
      exitCode: result.exitCode,
      output: `${result.stdout}${result.stderr}`,
    });
  }
  return true;
});

export const rebuildCatalogs = Effect.fn("i18nMergeCatalogs.rebuildCatalogs")(function* (input: {
  readonly rootDir?: string | undefined;
  readonly apps?: ReadonlyArray<string> | undefined;
  readonly ours?: string | undefined;
  readonly theirs?: string | undefined;
  readonly base?: string | undefined;
  readonly format?: boolean | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* resolveRepoRoot(input.rootDir);
  const apps = input.apps ?? I18N_APPS;
  const { oursCommit, theirsCommit, baseCommit } = yield* resolveMergeCommits(repoRoot, {
    ours: input.ours,
    theirs: input.theirs,
    base: input.base,
  });

  const appPlans: Array<{
    readonly app: string;
    readonly defaultRelPath: string;
    readonly defaultAbsPath: string;
    readonly localeEntries: ReadonlyArray<{
      readonly locale: string;
      readonly relPath: string;
      readonly absPath: string;
    }>;
  }> = [];
  const allCatalogRelPaths = new Set<string>();
  const allCatalogAbsPaths: Array<string> = [];

  for (const app of apps) {
    const config = yield* readGtConfig(repoRoot, app);
    const nonDefaultLocales = [
      ...new Set(config.locales.filter((locale) => locale !== config.defaultLocale)),
    ];
    const defaultRelPath = toPosixRelativePath(app, config.files.gt.output, config.defaultLocale);
    const defaultAbsPath = path.join(repoRoot, ...defaultRelPath.split("/"));
    allCatalogRelPaths.add(defaultRelPath);
    allCatalogAbsPaths.push(defaultAbsPath);

    const localeEntries = nonDefaultLocales.map((locale) => {
      const relPath = toPosixRelativePath(app, config.files.gt.output, locale);
      const absPath = path.join(repoRoot, ...relPath.split("/"));
      allCatalogRelPaths.add(relPath);
      allCatalogAbsPaths.push(absPath);
      return { locale, relPath, absPath };
    });

    appPlans.push({ app, defaultRelPath, defaultAbsPath, localeEntries });
  }

  yield* assertNoUnmergedNonCatalogFiles(repoRoot, allCatalogRelPaths);

  const writtenFiles: Array<string> = [];
  const missing: Array<MissingCatalogTranslation> = [];
  const backups = yield* backupCatalogFiles(allCatalogAbsPaths);

  const formatted = yield* Effect.gen(function* () {
    for (const plan of appPlans) {
      const snapshots = yield* Effect.forEach(
        plan.localeEntries,
        (entry) =>
          Effect.all(
            {
              base:
                baseCommit !== undefined
                  ? readCatalogAtCommit(repoRoot, baseCommit, entry.relPath)
                  : Effect.succeed<Catalog | undefined>(undefined),
              ours: readCatalogAtCommit(repoRoot, oursCommit, entry.relPath),
              theirs: readCatalogAtCommit(repoRoot, theirsCommit, entry.relPath),
              existing: readReadableCatalogFile(entry.absPath),
            },
            { concurrency: "unbounded" },
          ).pipe(Effect.map((catalogs) => ({ ...entry, ...catalogs }))),
        { concurrency: 4 },
      );

      const appDir = path.join(repoRoot, plan.app);
      yield* runGtGenerate(
        appDir,
        plan.defaultAbsPath,
        plan.localeEntries.map((entry) => entry.absPath),
      );

      const enRaw = yield* fs.readFileString(plan.defaultAbsPath);
      const enCatalog = yield* parseCatalogJson(enRaw, plan.defaultRelPath, { allowEmpty: false });
      writtenFiles.push(plan.defaultRelPath);

      for (const snapshot of snapshots) {
        const { catalog, missingKeys } = mergeCatalogForLocale({
          enCatalog,
          base: snapshot.base,
          ours: snapshot.ours,
          theirs: snapshot.theirs,
          existing: snapshot.existing,
        });
        yield* fs.makeDirectory(path.dirname(snapshot.absPath), { recursive: true });
        yield* fs.writeFileString(snapshot.absPath, serializeCatalog(catalog));
        writtenFiles.push(snapshot.relPath);
        for (const key of missingKeys) {
          missing.push({
            app: plan.app,
            locale: snapshot.locale,
            key,
            english: enCatalog[key],
          });
        }
      }
    }

    return input.format === false ? false : yield* formatCatalogFiles(repoRoot, writtenFiles);
  }).pipe(Effect.onError(() => restoreCatalogFiles(backups).pipe(Effect.ignore)));

  return {
    oursCommit,
    theirsCommit,
    baseCommit,
    apps: [...apps],
    writtenFiles,
    formatted,
    missing,
  } satisfies RebuildCatalogsResult;
});

const runCli = Effect.fn("i18nMergeCatalogs.runCli")(function* (input: {
  readonly installDriver: boolean;
  readonly driver: boolean;
  readonly ours: Option.Option<string>;
  readonly theirs: Option.Option<string>;
  readonly base: Option.Option<string>;
  readonly format: boolean;
  readonly baseFile: Option.Option<string>;
  readonly oursFile: Option.Option<string>;
  readonly theirsFile: Option.Option<string>;
  readonly catalogPath: Option.Option<string>;
}) {
  const hasPositional =
    Option.isSome(input.baseFile) ||
    Option.isSome(input.oursFile) ||
    Option.isSome(input.theirsFile) ||
    Option.isSome(input.catalogPath);
  const hasRefFlags =
    Option.isSome(input.ours) || Option.isSome(input.theirs) || Option.isSome(input.base);

  if (input.installDriver && input.driver) {
    return yield* new InvalidCliArgumentsError({
      reason: "Choose only one mode: --install-driver, --driver, or standalone rebuild.",
    });
  }

  if (input.installDriver) {
    if (hasPositional || hasRefFlags) {
      return yield* new InvalidCliArgumentsError({
        reason: "--install-driver does not accept ref flags or positional file arguments.",
      });
    }
    yield* installMergeDriver();
    yield* Console.log(
      `Installed local git merge driver "i18n-catalog" (${MERGE_DRIVER_COMMAND}).`,
    );
    return true;
  }

  if (input.driver) {
    if (hasRefFlags) {
      return yield* new InvalidCliArgumentsError({
        reason: "--driver does not accept --ours, --theirs, or --base.",
      });
    }
    if (
      Option.isNone(input.baseFile) ||
      Option.isNone(input.oursFile) ||
      Option.isNone(input.theirsFile)
    ) {
      return yield* new InvalidCliArgumentsError({
        reason: "--driver requires <base-file> <ours-file> <theirs-file> [path].",
      });
    }
    yield* mergeCatalogDriverFiles({
      baseFile: input.baseFile.value,
      oursFile: input.oursFile.value,
      theirsFile: input.theirsFile.value,
      catalogPath: Option.getOrUndefined(input.catalogPath),
    });
    return true;
  }

  if (hasPositional) {
    return yield* new InvalidCliArgumentsError({
      reason: "Positional file arguments are only valid with --driver.",
    });
  }

  const result = yield* rebuildCatalogs({
    ours: Option.getOrUndefined(input.ours),
    theirs: Option.getOrUndefined(input.theirs),
    base: Option.getOrUndefined(input.base),
    format: input.format,
  });

  if (input.format && !result.formatted && result.writtenFiles.length > 0) {
    yield* Console.warn(
      "Warning: local Vite+ binary not found; skipped formatting written catalogs.",
    );
  }

  if (result.missing.length > 0) {
    yield* Console.error(formatMissingTranslationsReport(result.missing));
    yield* Console.error(
      `\nRebuilt ${result.writtenFiles.length} catalog files across ${result.apps.join(", ")}, with ${result.missing.length} missing translation(s).`,
    );
    return false;
  }

  const formatNote = result.formatted ? " (formatted with vp fmt)" : "";
  yield* Console.log(
    `Rebuilt ${result.writtenFiles.length} catalog files across ${result.apps.join(", ")}${formatNote} with no missing translations.`,
  );
  return true;
});

export const i18nMergeCatalogsCommand = Command.make(
  "i18n-merge-catalogs",
  {
    installDriver: Flag.Boolean("install-driver").pipe(
      Flag.withDescription("Install the local git merge driver for GT translation catalogs."),
      Flag.withDefault(false),
    ),
    driver: Flag.Boolean("driver").pipe(
      Flag.withDescription(
        "Run as a git merge driver: --driver <base-file> <ours-file> <theirs-file> [path].",
      ),
      Flag.withDefault(false),
    ),
    ours: Flag.String("ours").pipe(
      Flag.withDescription("Git ref for our side of the merge."),
      Flag.optional,
    ),
    theirs: Flag.String("theirs").pipe(
      Flag.withDescription("Git ref for their side of the merge."),
      Flag.optional,
    ),
    base: Flag.String("base").pipe(
      Flag.withDescription("Git ref for the merge base."),
      Flag.optional,
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription("Format written catalogs with Vite+ (disable with --no-format)."),
      Flag.withDefault(true),
    ),
    baseFile: Argument.String("base-file").pipe(
      Argument.withDescription("Ancestor file path (%O) in --driver mode."),
      Argument.optional,
    ),
    oursFile: Argument.String("ours-file").pipe(
      Argument.withDescription("Current branch file path (%A) in --driver mode."),
      Argument.optional,
    ),
    theirsFile: Argument.String("theirs-file").pipe(
      Argument.withDescription("Other branch file path (%B) in --driver mode."),
      Argument.optional,
    ),
    catalogPath: Argument.String("path").pipe(
      Argument.withDescription("Optional repository path (%P) in --driver mode."),
      Argument.optional,
    ),
  },
  (input) =>
    runCli(input).pipe(
      Effect.catch((error) => Console.error(error.message).pipe(Effect.as(false))),
      // exitCode avoids process.exit() cutting off buffered output on macOS pipes.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Merge and rebuild GT translation catalogs across apps/web, apps/mobile, and apps/desktop.",
  ),
);

if (import.meta.main) {
  Command.run(i18nMergeCatalogsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
