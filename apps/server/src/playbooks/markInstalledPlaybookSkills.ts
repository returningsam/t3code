import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { managedPlaybook, readManagedMarker } from "@t3tools/playbooks/skills";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const PLAYBOOK_COMMANDS: ReadonlySet<string> = new Set(
  Object.values(PLAYBOOKS).map((playbook) => playbook.command),
);

/**
 * Marks the provider skills that are T3 Code's installed copies of a playbook, so a composer
 * that offers the playbook can hide them. Only skills named like a playbook command are read.
 */
export const markInstalledPlaybookSkills = Effect.fn("markInstalledPlaybookSkills")(function* (
  skills: ReadonlyArray<ServerProviderSkill>,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem> {
  if (!skills.some((skill) => PLAYBOOK_COMMANDS.has(skill.name))) return skills;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(skills, (skill) => {
    if (!PLAYBOOK_COMMANDS.has(skill.name)) return Effect.succeed(skill);
    return fileSystem.readFileString(skill.path).pipe(
      Effect.map(readManagedMarker),
      Effect.orElseSucceed(() => undefined),
      Effect.map((marker) => {
        const playbook = managedPlaybook(marker);
        const { t3Playbook: _stale, ...unmarked } = skill;
        return playbook !== undefined && PLAYBOOKS[playbook].command === skill.name
          ? { ...unmarked, t3Playbook: playbook }
          : unmarked;
      }),
    );
  });
});
