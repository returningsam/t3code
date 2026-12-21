// oxlint-disable effecttsgo/node-builtin-import -- Resolves real paths synchronously when matching file-access rules.
import {
  acpCanonicalPathForContainment,
  acpChangedPathsOfToolCall,
  acpPathIsWithinRoot,
  unknownRecord,
} from "@t3tools/provider-acp/server/clientPolicy";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodePath from "node:path";

import { decodeAntigravityPermissions } from "./AntigravityCommandRules.ts";

/** The `permissions` file rules from agy's `settings.json`. A rule covers its path and all in it. */
export interface AntigravityFileRules {
  /** The absolute paths `write_file(...)` allow rules name. */
  readonly allow: ReadonlyArray<string>;
  /** Paths a deny or ask rule names, and the files that hold these rules. They outrank allow. */
  readonly blocked: ReadonlyArray<string>;
  /** A deny or ask rule T3 cannot read blocks every write. */
  readonly blockAll: boolean;
}

// Denying a read also denies the write; these other actions never cover files.
const NON_FILE_RULE = /^(?:command|unsandboxed|read_url|execute_url|download_url|mcp)\(/;

/** A full path to a file or folder. On Windows it names a local drive, as network paths don't. */
const isFullPath = (path: string) =>
  NodePath.isAbsolute(path) &&
  !path.includes("\0") &&
  (NodePath.sep === "/" || /^[A-Za-z]:[\\/]/.test(path));

const isPlainFullPath = (path: string) => isFullPath(path) && !path.split(/[\\/]/).includes("..");

/**
 * Reads agy's `settings.json` text. Malformed settings have no rules. No allow rule covers
 * `protectedPaths`, where agy keeps these rules, so an allowed edit can't add more.
 */
export function parseAntigravityFileRules(
  settingsJson: string,
  protectedPaths: ReadonlyArray<string>,
): AntigravityFileRules {
  const permissions = decodeAntigravityPermissions(settingsJson);
  const allow = (permissions?.allow ?? []).flatMap((entry) => {
    const path = /^write_file\((.*)\)$/s.exec(entry.trim())?.[1]?.trim();
    return path !== undefined && isPlainFullPath(path) ? [path] : [];
  });
  const blocked = [...protectedPaths];
  let blockAll = false;
  for (const entry of [...(permissions?.deny ?? []), ...(permissions?.ask ?? [])]) {
    const rule = entry.trim();
    if (NON_FILE_RULE.test(rule)) continue;
    const path = /^(?:write_file|read_file)\((.*)\)$/s.exec(rule)?.[1]?.trim();
    if (path === undefined || !isPlainFullPath(path) || /[*?[]/.test(path)) blockAll = true;
    else blocked.push(path);
  }
  return { allow, blocked, blockAll };
}

/** Every file an edit writes, or undefined when the request is no plain edit or hides a path. */
function editedPaths(
  toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
): ReadonlyArray<string> | undefined {
  const rawInput = unknownRecord(toolCall.rawInput);
  // `write_file` grants no delete or rename, which agy runs as shell commands.
  if (toolCall.kind !== "edit" || typeof rawInput?.CommandLine === "string") return undefined;
  for (const entry of toolCall.content ?? []) {
    const changes = unknownRecord(entry)?.changes;
    if (changes === undefined || changes === null) continue;
    if (!Array.isArray(changes)) return undefined;
    for (const change of changes) {
      const operation = unknownRecord(change)?.operation;
      if (operation !== "add" && operation !== "modify") return undefined;
    }
  }
  const changed = acpChangedPathsOfToolCall(toolCall);
  if (changed === "unknown") return undefined;
  const paths = [...changed];
  // agy names the file `Path` or `TargetFile`, keys the shared reader does not know.
  for (const [key, value] of Object.entries(rawInput ?? {})) {
    if (!/(?:path|file|dir|directory|folder|uri)s?$/i.test(key)) continue;
    if (typeof value !== "string") return undefined;
    paths.push(value);
  }
  // A trailing separator hides a dangling link from the path check.
  const readable = paths.every((path) => isFullPath(path) && !/[\\/]$/.test(path));
  return paths.length > 0 && readable ? paths : undefined;
}

// The default macOS and Windows file systems ignore case. One lowercasing keeps U+017F and s apart,
// and uppercasing first keeps U+1E9E and ss apart.
const foldCase = (path: string) => path.normalize("NFD").toLowerCase().toUpperCase().toLowerCase();

/** Whether a deny or ask rule covers any of the readings, as the rule is written or resolved. */
function pathBlocked(readings: ReadonlyArray<string>, blocked: ReadonlyArray<string>): boolean {
  return blocked.some((rule) => {
    const root = acpCanonicalPathForContainment(rule);
    return (
      root === undefined ||
      readings.some((path) =>
        [rule, root].some((folder) => acpPathIsWithinRoot(foldCase(path), foldCase(folder))),
      )
    );
  });
}

/**
 * The folder an allow rule covers. The agent can swap a folder it may write for a link, which would
 * move the rule with it, so a rule whose path runs through a link covers nothing. macOS's own
 * links, `/tmp`, `/var`, and `/etc`, only add `/private`.
 */
function allowedRoot(rule: string): string | undefined {
  const root = acpCanonicalPathForContainment(rule);
  if (root === undefined || NodePath.dirname(root) === root) return undefined;
  const written = NodePath.resolve(rule);
  return [written, `/private${written}`].includes(root) ? root : undefined;
}

function pathAllowed(path: string, allow: ReadonlyArray<string>): boolean {
  return allow.some((rule) => {
    const root = allowedRoot(rule);
    return root !== undefined && acpPathIsWithinRoot(path, root);
  });
}

/**
 * Whether agy's rules allow a file change: every path it names, with links resolved, is inside a
 * `write_file(...)` allow rule and outside every deny and ask rule. Deletes and renames never are.
 */
export function antigravityFileRulesAllow(
  rules: AntigravityFileRules,
  toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
): boolean {
  if (rules.blockAll || rules.allow.length === 0) return false;
  const paths = editedPaths(toolCall);
  if (paths === undefined) return false;
  return paths.every((path) =>
    // The system follows a link before `..`; agy may drop `..` from the text first.
    [path, NodePath.normalize(path)].every((reading) => {
      const target = acpCanonicalPathForContainment(reading);
      return (
        target !== undefined &&
        !pathBlocked([reading, target], rules.blocked) &&
        pathAllowed(target, rules.allow)
      );
    }),
  );
}
