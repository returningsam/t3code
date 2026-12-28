// oxlint-disable effecttsgo/node-builtin-import -- rmdir removes a folder only when it is empty, which FileSystem.remove cannot promise.
import * as NodeFSP from "node:fs/promises";

import {
  PlaybookId,
  type PlaybookSkillEntry,
  type PlaybookSkillProvider,
  type PlaybookSkillState,
  ServerPlaybookSkillsError,
  type ServerPlaybookSkillsStatus,
} from "@t3tools/contracts/playbooks";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import {
  type ManagedFileMarker,
  managedPlaybook,
  playbookSkillDigestSource,
  readManagedMarker,
  renderPlaybookSkill,
  renderReviewerAgents,
  REVIEWER_AGENT_PLAYBOOKS,
  reviewerAgentDigestSource,
} from "@t3tools/playbooks/skills";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type CoordinatePrompts, renderPlaybookMain } from "./playbookMain.ts";

export interface InstalledPlaybookSkill {
  readonly playbook: PlaybookId;
  /** False when the copy was written for other settings, playbook text, or app version. */
  readonly current: boolean;
}

/**
 * Installs the playbooks as native skills in the provider homes on this machine, and keeps the
 * installed copies current. It writes and removes only files that carry its own marker.
 */
export class PlaybookSkills extends Context.Service<
  PlaybookSkills,
  {
    readonly status: Effect.Effect<ServerPlaybookSkillsStatus, ServerPlaybookSkillsError>;
    /** Writes every turned-on playbook whose name is free or already T3 Code's. */
    readonly install: Effect.Effect<ServerPlaybookSkillsStatus, ServerPlaybookSkillsError>;
    readonly uninstall: Effect.Effect<ServerPlaybookSkillsStatus, ServerPlaybookSkillsError>;
    /** Rewrites out-of-date copies this server installed. Installs nothing new. */
    readonly refresh: Effect.Effect<void>;
    /** Says whether the skill file a provider reports is T3 Code's copy of a playbook. */
    readonly inspect: (skillPath: string) => Effect.Effect<InstalledPlaybookSkill | undefined>;
  }
>()("t3/playbooks/PlaybookSkills") {}

interface Target {
  readonly provider: PlaybookSkillProvider;
  /** The provider's home. Nothing installs unless it exists. */
  readonly home: string;
  readonly skills: string;
  readonly agents?: string;
  /** Where the provider keeps user commands, which a skill of the same name would replace. */
  readonly commands?: string;
}

interface Bundle {
  readonly entry: Pick<PlaybookSkillEntry, "kind" | "name" | "playbook">;
  readonly version: string;
  readonly owns: (marker: ManagedFileMarker | undefined) => boolean;
  /** A skill's own folder. An agent is one file in a folder it shares with the user's agents. */
  readonly directory?: string;
  /** Files of the user's that installing this bundle would stop the provider from running. */
  readonly replaces?: ReadonlyArray<string>;
  /** In write order. The last file is written last, so its version says the bundle landed. */
  readonly files: ReadonlyArray<{ readonly filePath: string; readonly contents: string }>;
}

type FileState = "absent" | "foreign" | { readonly version: string };

const REFERENCES_DIRECTORY = "references";
const MAX_MANAGED_FILE_BYTES = BigInt(1_000_000);
// The folder `writeFileStringAtomically` works in, which a server killed mid-write leaves behind.
const isWriteLeftover = (name: string) => name.startsWith("t3-write-");

// A PR thread started from the installed Coordinate skill gets the typed command, which
// dispatch then routes to the installed Implement copy or expands inline.
const skillCoordinatePrompts = (settings: ServerSettingsValue): CoordinatePrompts => ({
  implementPrompt: settings.playbooks.implement.enabled ? `/${PLAYBOOKS.implement.command}` : null,
  screenshotsPrompt: settings.playbooks.screenshots.enabled
    ? `/${PLAYBOOKS.screenshots.command}`
    : null,
});

const isSkillsError = Schema.is(ServerPlaybookSkillsError);
const failed = (cause: unknown) =>
  isSkillsError(cause) ? cause : new ServerPlaybookSkillsError({ reason: "failed", cause });

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const home = yield* HostProcess.HomeDirectory;
  const lock = yield* Semaphore.make(1);
  // Present while this server has installed copies. A dev server shares the home folder but not
  // the state folder, so it never rewrites copies the installed app owns.
  const installedMarker = path.join(config.stateDir, "playbook-skills-installed");

  // The provider folders may be links into a dotfiles checkout: T3 Code writes where the
  // provider reads. Only a linked skill folder, `references` folder, or file is left alone.
  const targets: ReadonlyArray<Target> = [
    {
      provider: "claude",
      home: path.join(home, ".claude"),
      skills: path.join(home, ".claude", "skills"),
      agents: path.join(home, ".claude", "agents"),
      commands: path.join(home, ".claude", "commands"),
    },
    {
      provider: "antigravity",
      home: path.join(home, ".gemini"),
      skills: path.join(home, ".gemini", "config", "skills"),
    },
  ];

  const versionOf = (source: string) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(source))
      .pipe(Effect.map((hex) => hex.slice(0, 16)));

  const skillVersion = (settings: ServerSettingsValue, playbookId: PlaybookId) => {
    const main = renderPlaybookMain(
      settings,
      playbookId,
      "skill",
      skillCoordinatePrompts(settings),
    );
    return versionOf(playbookSkillDigestSource(PLAYBOOKS[playbookId], main)).pipe(
      Effect.map((version) => ({ main, version })),
    );
  };

  const bundlesFor = Effect.fn("PlaybookSkills.bundlesFor")(function* (
    settings: ServerSettingsValue,
    target: Target,
  ) {
    const bundles: Array<Bundle> = [];
    for (const playbookId of PlaybookId.literals) {
      const playbook = PLAYBOOKS[playbookId];
      const { main, version } = yield* skillVersion(settings, playbookId);
      const directory = path.join(target.skills, playbook.command);
      bundles.push({
        entry: { kind: "skill", name: playbook.command, playbook: playbookId },
        version,
        owns: (marker) => managedPlaybook(marker) === playbookId,
        directory,
        replaces:
          target.commands === undefined
            ? []
            : [path.join(target.commands, `${playbook.command}.md`)],
        files: renderPlaybookSkill({ playbook, main, version }).map((file) => ({
          filePath: path.join(directory, ...file.relativePath.split("/")),
          contents: file.contents,
        })),
      });
    }
    if (target.agents !== undefined) {
      const version = yield* versionOf(reviewerAgentDigestSource());
      for (const agent of renderReviewerAgents(version)) {
        bundles.push({
          entry: { kind: "agent", name: agent.name },
          version,
          owns: (marker) => marker?.managed === agent.name,
          files: [{ filePath: path.join(target.agents, agent.fileName), contents: agent.contents }],
        });
      }
    }
    return bundles;
  });

  const isSymlink = (filePath: string) =>
    fs.readLink(filePath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const isDirectory = (directory: string) =>
    fs.stat(directory).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

  // Undefined when the folder exists but cannot be listed, so callers never read that as empty.
  const listDirectory = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      Effect.orElseSucceed(() => undefined),
    );

  // Anything that is not a plain file carrying this bundle's marker is someone else's.
  const fileState = Effect.fn("PlaybookSkills.fileState")(function* (
    bundle: Bundle,
    filePath: string,
  ): Effect.fn.Return<FileState> {
    if (yield* isSymlink(filePath)) return "foreign";
    const info = yield* fs.stat(filePath).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      Effect.orElseSucceed(() => undefined),
    );
    if (info === null) return "absent";
    // A pipe or device would block the read, and a file this large is not one T3 Code wrote.
    if (info === undefined || info.type !== "File" || info.size > MAX_MANAGED_FILE_BYTES) {
      return "foreign";
    }
    const contents = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));
    const marker = contents === undefined ? undefined : readManagedMarker(contents);
    return marker !== undefined && bundle.owns(marker) ? { version: marker.version } : "foreign";
  });

  const referencesDirectory = (bundle: Bundle) =>
    bundle.directory === undefined ? undefined : path.join(bundle.directory, REFERENCES_DIRECTORY);

  /** The files in the skill's `references` folder, or undefined when it cannot be listed. */
  const referenceFiles = (bundle: Bundle) => {
    const directory = referencesDirectory(bundle);
    if (directory === undefined) return Effect.succeed<ReadonlyArray<string>>([]);
    return listDirectory(directory).pipe(
      Effect.map((names) =>
        names?.filter((name) => !isWriteLeftover(name)).map((name) => path.join(directory, name)),
      ),
    );
  };

  // A skill folder without SKILL.md is T3 Code's only when all it holds are T3 Code's reference
  // files, which an install that stopped early leaves behind.
  const holdsOnlyOwnFiles = Effect.fn("PlaybookSkills.holdsOnlyOwnFiles")(function* (
    bundle: Bundle,
    directory: string,
  ) {
    const entries = yield* listDirectory(directory);
    if (
      entries === undefined ||
      entries.some((entry) => entry !== REFERENCES_DIRECTORY && !isWriteLeftover(entry))
    ) {
      return false;
    }
    const references = yield* referenceFiles(bundle);
    if (references === undefined) return false;
    const states = yield* Effect.forEach(references, (filePath) => fileState(bundle, filePath));
    return states.every((state) => typeof state === "object");
  });

  const classify = Effect.fn("PlaybookSkills.classify")(function* (
    bundle: Bundle,
  ): Effect.fn.Return<PlaybookSkillState> {
    // Where no copy is installed yet, a file whose name the skill would take keeps it.
    const blocked = Effect.forEach(bundle.replaces ?? [], (filePath) =>
      fs.exists(filePath).pipe(Effect.orElseSucceed(() => true)),
    ).pipe(Effect.map((taken) => taken.includes(true)));
    if (bundle.directory !== undefined) {
      if (yield* isSymlink(bundle.directory)) return "conflict";
      const exists = yield* fs.exists(bundle.directory).pipe(Effect.orElseSucceed(() => true));
      if (!exists) return (yield* blocked) ? "conflict" : "missing";
      if (!(yield* isDirectory(bundle.directory))) return "conflict";
      // A linked `references` folder would send writes and removals somewhere else.
      if (yield* isSymlink(path.join(bundle.directory, REFERENCES_DIRECTORY))) return "conflict";
    }
    const states = yield* Effect.forEach(bundle.files, (file) => fileState(bundle, file.filePath));
    if (states.includes("foreign")) return "conflict";
    if (states.at(-1) === "absent") {
      if (yield* blocked) return "conflict";
      return bundle.directory !== undefined && !(yield* holdsOnlyOwnFiles(bundle, bundle.directory))
        ? "conflict"
        : "missing";
    }
    return states.every((state) => typeof state === "object" && state.version === bundle.version)
      ? "current"
      : "outdated";
  });

  /** Removes the file when it carries this bundle's marker, and says whether it did. */
  const removeOwned = (bundle: Bundle, filePath: string) =>
    fileState(bundle, filePath).pipe(
      Effect.flatMap((state) =>
        typeof state === "object"
          ? fs.remove(filePath).pipe(
              Effect.as(true),
              Effect.catchIf(isNotFound, () => Effect.succeed(false)),
            )
          : Effect.succeed(false),
      ),
    );

  // rmdir, not a recursive remove: it fails on a folder that still holds a file of the user's.
  const removeDirectoryIfEmpty = (directory: string) =>
    Effect.promise(() =>
      NodeFSP.rmdir(directory).then(
        () => undefined,
        () => undefined,
      ),
    );

  const write = Effect.fn("PlaybookSkills.write")(function* (bundle: Bundle) {
    for (const file of bundle.files) {
      yield* writeFileStringAtomically(file).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    }
    const written = new Set(bundle.files.map((file) => file.filePath));
    for (const filePath of (yield* referenceFiles(bundle)) ?? []) {
      if (!written.has(filePath)) yield* removeOwned(bundle, filePath);
    }
  });

  const remove = Effect.fn("PlaybookSkills.remove")(function* (bundle: Bundle) {
    const references = referencesDirectory(bundle);
    if (bundle.directory !== undefined && (yield* isSymlink(bundle.directory))) return;
    const linkedReferences = references !== undefined && (yield* isSymlink(references));
    const inReferences = (filePath: string) => path.dirname(filePath) === references;
    let removedReference = false;
    let removedAny = false;
    // SKILL.md first, so a removal that stops early leaves nothing that claims to be installed.
    const known = bundle.files.toReversed().map((file) => file.filePath);
    const leftover = linkedReferences ? [] : ((yield* referenceFiles(bundle)) ?? []);
    for (const filePath of new Set([...known, ...leftover])) {
      if (linkedReferences && inReferences(filePath)) continue;
      if (!(yield* removeOwned(bundle, filePath))) continue;
      removedAny = true;
      removedReference ||= inReferences(filePath);
    }
    // Only a folder T3 Code just emptied: an empty folder of the user's stays.
    if (references !== undefined && removedReference) yield* removeDirectoryIfEmpty(references);
    if (bundle.directory !== undefined && removedAny) {
      yield* removeDirectoryIfEmpty(bundle.directory);
    }
  });

  const wanted = (settings: ServerSettingsValue, bundle: Bundle) =>
    bundle.entry.playbook === undefined
      ? REVIEWER_AGENT_PLAYBOOKS.some((playbookId) => settings.playbooks[playbookId].enabled)
      : settings.playbooks[bundle.entry.playbook].enabled;

  const readStatus = (settings: ServerSettingsValue) =>
    Effect.forEach(targets, (target) =>
      Effect.gen(function* () {
        const available = yield* isDirectory(target.home);
        const entries = yield* Effect.forEach(yield* bundlesFor(settings, target), (bundle) =>
          (available ? classify(bundle) : Effect.succeed<PlaybookSkillState>("missing")).pipe(
            Effect.map((state) => ({ ...bundle.entry, state })),
          ),
        );
        return { provider: target.provider, directory: target.skills, available, entries };
      }),
    ).pipe(Effect.map((providers) => ({ providers })));

  /**
   * Runs `work` on every bundle, then fails with the first error, so one folder that cannot be
   * written does not leave the bundles after it untouched.
   */
  const forEachBundle = Effect.fn("PlaybookSkills.forEachBundle")(function* <E, R>(
    settings: ServerSettingsValue,
    work: (bundle: Bundle) => Effect.Effect<void, E, R>,
    options?: { readonly availableOnly?: boolean },
  ) {
    const failures: Array<ServerPlaybookSkillsError> = [];
    for (const target of targets) {
      if (options?.availableOnly === true && !(yield* isDirectory(target.home))) continue;
      for (const bundle of yield* bundlesFor(settings, target)) {
        yield* work(bundle).pipe(
          Effect.mapError(failed),
          Effect.catch((error) => Effect.sync(() => void failures.push(error))),
        );
      }
    }
    const first = failures[0];
    if (first !== undefined) return yield* first;
  });

  /** Writes each bundle of the providers on this machine that `shouldWrite` picks. */
  const writeBundles = (
    settings: ServerSettingsValue,
    shouldWrite: (bundle: Bundle, state: PlaybookSkillState) => boolean,
  ) =>
    forEachBundle(
      settings,
      (bundle) =>
        Effect.flatMap(classify(bundle), (state) =>
          shouldWrite(bundle, state) ? write(bundle) : Effect.void,
        ),
      { availableOnly: true },
    );

  // Under the lock, so a read never sees a half-written install and reports its folder as taken.
  const status = lock.withPermits(1)(
    serverSettings.getSettings.pipe(Effect.flatMap(readStatus), Effect.mapError(failed)),
  );

  const install = lock.withPermits(1)(
    Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings;
      if (!settings.worktreeWorkflowEnabled) {
        return yield* new ServerPlaybookSkillsError({ reason: "disabled" });
      }
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(installedMarker, "");
      yield* writeBundles(
        settings,
        (bundle, state) =>
          wanted(settings, bundle) && (state === "missing" || state === "outdated"),
      );
      return yield* readStatus(settings);
    }).pipe(Effect.mapError(failed)),
  );

  const uninstall = lock.withPermits(1)(
    Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings;
      yield* forEachBundle(settings, remove);
      yield* fs.remove(installedMarker).pipe(Effect.catchIf(isNotFound, () => Effect.void));
      return yield* readStatus(settings);
    }).pipe(Effect.mapError(failed)),
  );

  // Not gated on the Labs switch: an installed copy stays a provider skill with the switch off,
  // and the provider must never run one that is out of date.
  const refresh = lock
    .withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* fs.exists(installedMarker))) return;
        const settings = yield* serverSettings.getSettings;
        yield* writeBundles(settings, (_bundle, state) => state === "outdated");
      }),
    )
    .pipe(Effect.ignoreCause({ log: true }));

  const inspect = Effect.fn("PlaybookSkills.inspect")(
    function* (skillPath: string) {
      const marker = readManagedMarker(yield* fs.readFileString(skillPath));
      const playbook = managedPlaybook(marker);
      if (marker === undefined || playbook === undefined) return undefined;
      const { version } = yield* skillVersion(yield* serverSettings.getSettings, playbook);
      return { playbook, current: marker.version === version };
    },
    Effect.orElseSucceed(() => undefined),
  );

  // An app update changes the built-in text, so the first refresh runs once settings have loaded.
  yield* serverSettings.ready.pipe(Effect.ignore, Effect.andThen(refresh), Effect.forkScoped);
  yield* serverSettings.streamChanges.pipe(
    Stream.map((settings) =>
      JSON.stringify([settings.worktreeWorkflowEnabled, settings.playbooks, settings.coordinate]),
    ),
    Stream.changes,
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  return PlaybookSkills.of({ status, install, uninstall, refresh, inspect });
});

export const layer = Layer.effect(PlaybookSkills, make);
