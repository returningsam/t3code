// Primary discovery queries `agy -p /skills --output-format json`, which includes built-in,
// user, project, and plugin skills. The filesystem scanner is the fallback when that fails.
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { parse as parseYamlDocument } from "yaml";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
/** The `$name` token composers insert, matching `packages/shared/src/inlineSkills.ts`. */
const SKILL_MENTION_PATTERN =
  /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;
const LEADING_COMMANDS_PATTERN = /^(?:\/[a-zA-Z0-9][a-zA-Z0-9:_-]*(?:\s+|$))+/u;
const LINE_COMMAND_PATTERN = /^[ \t]*\/([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/u;
const CODE_FENCE_PATTERN = /^[ \t]*(?:```|~~~)/u;
const MAX_SKILL_BYTES = 1_000_000;
const SKILLS_CLI_TIMEOUT_MS = 10_000;

const AgySkillsResponse = Schema.Struct({
  status: Schema.optional(Schema.NullOr(Schema.String)),
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              skills: Schema.optional(
                Schema.NullOr(
                  Schema.Array(
                    Schema.Struct({
                      name: Schema.String,
                      description: Schema.optional(Schema.NullOr(Schema.String)),
                      path: Schema.String,
                      builtin: Schema.optional(Schema.NullOr(Schema.Boolean)),
                      plugin: Schema.optional(Schema.NullOr(Schema.String)),
                      model_invocable: Schema.optional(Schema.NullOr(Schema.Boolean)),
                    }),
                  ),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});
const decodeAgySkillsResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(AgySkillsResponse),
);

const isPathInside = (path: Path.Path, candidate: string, root: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

/** Parses `agy -p /skills --output-format json`. */
export const parseAgySkillsJson = Effect.fn("parseAgySkillsJson")(function* (
  output: string,
  cwd: string,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill> | undefined, never, Path.Path> {
  const path = yield* Path.Path;
  const parsed = Option.getOrUndefined(decodeAgySkillsResponse(output.trim()));
  if (
    parsed === undefined ||
    (parsed.status !== undefined && parsed.status !== null && parsed.status !== "SUCCESS")
  ) {
    return undefined;
  }
  const raw = parsed.command?.data?.skills;
  if (raw === undefined) return undefined;
  const skillsByName = new Map<string, ServerProviderSkill>();
  for (const entry of raw ?? []) {
    const name = entry.name.trim();
    const skillPath = entry.path.trim();
    if (name.length === 0 || skillPath.length === 0 || skillsByName.has(name)) continue;
    const scope =
      entry.builtin === true
        ? "system"
        : entry.plugin?.trim()
          ? "user"
          : isPathInside(path, skillPath, cwd)
            ? "project"
            : "user";
    const description = entry.description?.trim();
    skillsByName.set(name, {
      name,
      path: skillPath,
      scope,
      enabled: true,
      ...(description ? { description } : {}),
      ...(entry.model_invocable === false ? { userInvocationOnly: true } : {}),
    });
  }
  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});

/** Runs `agy -p /skills --output-format json` in `cwd`, returning `undefined` on failure. */
export const discoverAgySkillsFromCli = Effect.fn("discoverAgySkillsFromCli")(function* (options: {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}): Effect.fn.Return<
  ReadonlyArray<ServerProviderSkill> | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const probeEnvironment = providerProbeEnvironment(options.environment);
  const args = ["-p", "/skills", "--output-format", "json"];
  const collected = yield* resolveSpawnCommand(options.binaryPath, args, {
    env: probeEnvironment,
  }).pipe(
    Effect.flatMap((spawnCommand) =>
      spawnAndCollect(
        options.binaryPath,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: options.cwd,
          env: probeEnvironment,
          extendEnv: false,
          shell: spawnCommand.shell,
        }),
      ),
    ),
    Effect.timeoutOption(SKILLS_CLI_TIMEOUT_MS),
    Effect.result,
  );
  if (Result.isFailure(collected) || Option.isNone(collected.success)) return undefined;
  if (collected.success.value.code !== 0) return undefined;
  const canonicalCwd = yield* fileSystem
    .realPath(options.cwd)
    .pipe(Effect.orElseSucceed(() => options.cwd));
  return yield* parseAgySkillsJson(collected.success.value.stdout, canonicalCwd);
});

const decodePluginManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
);
/** The enabled state `agy plugin enable/disable` writes. A plugin it never saw is enabled. */
const decodeAgyConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Struct({ enabled: Schema.optionalKey(Schema.Unknown) }),
        ),
      ),
    }),
  ),
);

const orUndefined = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catch(() => Effect.undefined));

function parseFrontmatter(contents: string) {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) return {};
  try {
    const parsed: unknown = parseYamlDocument(match[1] ?? "");
    if (typeof parsed !== "object" || parsed === null) return {};
    const { name, description } = parsed as Record<string, unknown>;
    return {
      ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
      ...(typeof description === "string" && description.trim()
        ? { description: description.trim() }
        : {}),
    };
  } catch {
    return {};
  }
}

export const discoverAgySkills = Effect.fn("discoverAgySkills")(function* (
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = environment.HOME?.trim() || (yield* HostProcess.HomeDirectory);
  const geminiHome = path.join(home, ".gemini");
  const skillsByName = new Map<string, ServerProviderSkill>();

  const scanRoot = Effect.fn("scanAgySkillRoot")(function* (
    directory: string,
    scope: "user" | "project",
    namePrefix = "",
  ) {
    const entries = yield* orUndefined(fileSystem.readDirectory(directory));
    for (const entry of (entries ?? []).toSorted()) {
      const skillPath = path.join(directory, entry, "SKILL.md");
      const info = yield* orUndefined(fileSystem.stat(skillPath));
      if (info?.type !== "File" || info.size > MAX_SKILL_BYTES) continue;
      const contents = yield* orUndefined(fileSystem.readFileString(skillPath));
      if (contents === undefined) continue;
      const frontmatter = parseFrontmatter(contents);
      const name = `${namePrefix}${frontmatter.name ?? entry}`;
      if (skillsByName.has(name)) continue;
      skillsByName.set(name, {
        name,
        path: skillPath,
        scope,
        enabled: true,
        ...(frontmatter.description ? { description: frontmatter.description } : {}),
      });
    }
  });

  yield* scanRoot(path.join(geminiHome, "config", "skills"), "user");
  yield* scanRoot(path.resolve(cwd, ".gemini", "skills"), "project");
  yield* scanRoot(path.join(geminiHome, "antigravity-cli", "skills"), "user");
  yield* scanRoot(path.join(home, ".agents", "skills"), "user");
  yield* scanRoot(path.resolve(cwd, ".agents", "skills"), "project");
  yield* scanRoot(path.resolve(cwd, ".agent", "skills"), "project");

  const pluginsDirectory = path.join(geminiHome, "config", "plugins");
  const config = yield* orUndefined(
    fileSystem
      .readFileString(path.join(geminiHome, "config", "config.json"))
      .pipe(Effect.flatMap(decodeAgyConfig)),
  );
  const pluginFolders = yield* orUndefined(fileSystem.readDirectory(pluginsDirectory));
  for (const folder of (pluginFolders ?? []).toSorted()) {
    const manifest = yield* orUndefined(
      fileSystem
        .readFileString(path.join(pluginsDirectory, folder, "plugin.json"))
        .pipe(Effect.flatMap(decodePluginManifest)),
    );
    if (manifest === undefined) continue;
    const pluginName = manifest.name?.trim() || folder;
    if (config?.plugins?.[pluginName]?.enabled === false) continue;
    yield* scanRoot(path.join(pluginsDirectory, folder, "skills"), "user", `${pluginName}:`);
  }

  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});

/** Known skills named by a `/name` that opens a line outside a code fence, in order. */
function lineSkillCommands(prompt: string, skillNames: ReadonlySet<string>): string[] {
  const names: string[] = [];
  let fenced = false;
  for (const line of prompt.split(/\r?\n/u)) {
    if (CODE_FENCE_PATTERN.test(line)) {
      fenced = !fenced;
      continue;
    }
    const name = fenced ? undefined : LINE_COMMAND_PATTERN.exec(line)?.[1];
    if (name !== undefined && skillNames.has(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

// agy expands only the `/name` tokens that open a prompt, so known `$name` mentions, and known
// `/name` commands that open a later line, become leading `/name` commands. Agents sending a
// request often put a note before its command. Text before `mentionsFrom` is handoff history
// and stays as is.
export function rewriteAgySkillMentions(
  prompt: string,
  skillNames: ReadonlySet<string>,
  mentionsFrom = 0,
): string {
  if (mentionsFrom > 0) {
    const user = rewriteAgySkillMentions(prompt.slice(mentionsFrom), skillNames);
    const leading = LEADING_COMMANDS_PATTERN.exec(user)?.[0] ?? "";
    const context = prompt.slice(0, mentionsFrom);
    return leading === ""
      ? `${context}${user}`
      : `${leading.trimEnd()} ${context}${user.slice(leading.length)}`;
  }
  const mentioned: string[] = [];
  const rewritten = prompt.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) => {
    if (!skillNames.has(name)) return match;
    if (!mentioned.includes(name)) mentioned.push(name);
    return `${prefix}/${name}`;
  });
  for (const name of lineSkillCommands(prompt, skillNames)) {
    if (!mentioned.includes(name)) mentioned.push(name);
  }
  const leadingPrefix = LEADING_COMMANDS_PATTERN.exec(rewritten)?.[0] ?? "";
  const leading = new Set(
    leadingPrefix
      .split(/\s+/u)
      .filter(Boolean)
      .map((command) => command.slice(1)),
  );
  const missing = mentioned.filter((name) => !leading.has(name));
  if (missing.length === 0) return rewritten;
  const hoisted = missing.map((name) => `/${name}`).join(" ");
  if (leadingPrefix === "") return `${hoisted} ${rewritten}`;
  const tail = rewritten.slice(leadingPrefix.length);
  return tail.length === 0
    ? `${leadingPrefix.trimEnd()} ${hoisted}`
    : `${leadingPrefix.trimEnd()} ${hoisted} ${tail}`;
}
