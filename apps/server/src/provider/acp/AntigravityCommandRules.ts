import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The `permissions` command rules from agy's `settings.json`. */
export interface AntigravityCommandRules {
  /** The words each `command(...)` allow rule's command must start with. */
  readonly allow: ReadonlyArray<ReadonlyArray<string>>;
  /** Programs a deny or ask rule names. agy ranks both above allow. */
  readonly blockedPrograms: ReadonlySet<string>;
  /** A deny or ask rule T3 cannot read, such as `regex:`, blocks every command. */
  readonly blockAll: boolean;
}

export const NO_ANTIGRAVITY_COMMAND_RULES: AntigravityCommandRules = {
  allow: [],
  blockedPrograms: new Set(),
  blockAll: false,
};

const decodeAgySettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      permissions: Schema.optional(
        Schema.Struct({
          allow: Schema.optional(Schema.Array(Schema.String)),
          deny: Schema.optional(Schema.Array(Schema.String)),
          ask: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
);

/** The rule lists in agy's `settings.json` text, or undefined when it has none or is malformed. */
export const decodeAntigravityPermissions = (settingsJson: string) =>
  Option.getOrUndefined(decodeAgySettings(settingsJson))?.permissions;

interface SimpleCommand {
  readonly words: ReadonlyArray<string>;
  readonly redirects: number;
}

const CONTROL_CHARACTER = /[\x00-\x08\x0b-\x1f\x7f]/;

/**
 * Splits a POSIX command line into its simple commands at `;`, newlines, `&&`, `||`, and `|`.
 * Undefined for anything that can run or read something its words don't show: expansions,
 * globs, subshells, braces, here-docs, input redirects, and output to anything but /dev/null.
 */
function splitCommandLine(line: string): ReadonlyArray<SimpleCommand> | undefined {
  if (CONTROL_CHARACTER.test(line)) return undefined;
  const commands: Array<SimpleCommand> = [];
  let words: Array<string> = [];
  let redirects = 0;
  let word = "";
  let inWord = false;
  let quoted = false;
  let redirectTarget = false;
  let dangling = false;

  const endWord = () => {
    if (!inWord) return true;
    if (redirectTarget) {
      if (word !== "/dev/null") return false;
      redirectTarget = false;
    } else {
      words.push(word);
    }
    word = "";
    inWord = false;
    quoted = false;
    return true;
  };
  const endCommand = (operator: string) => {
    if (!endWord() || redirectTarget) return false;
    if (words.length === 0) return redirects === 0 && operator === "\n";
    commands.push({ words, redirects });
    words = [];
    redirects = 0;
    dangling = operator !== ";" && operator !== "\n";
    return true;
  };

  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    const next = line[index + 1];
    if (char === "'") {
      const end = line.indexOf("'", index + 1);
      if (end < 0) return undefined;
      word += line.slice(index + 1, end);
      inWord = quoted = true;
      index = end;
    } else if (char === '"') {
      let cursor = index + 1;
      for (;;) {
        const inner = line[cursor];
        if (inner === undefined || inner === "`" || inner === "$") return undefined;
        if (inner === '"') break;
        const escaped = line[cursor + 1];
        if (inner === "\\" && escaped !== undefined && '$`"\\\n'.includes(escaped)) {
          if (escaped !== "\n") word += escaped;
          cursor += 2;
          continue;
        }
        word += inner;
        cursor += 1;
      }
      inWord = quoted = true;
      index = cursor;
    } else if (char === "\\") {
      if (next === undefined) return undefined;
      if (next !== "\n") {
        word += next;
        inWord = quoted = true;
      }
      index += 1;
    } else if (char === " " || char === "\t") {
      if (!endWord()) return undefined;
    } else if (char === "\n" || char === ";") {
      if (!endCommand(char)) return undefined;
    } else if ((char === "&" || char === "|") && next === char) {
      if (!endCommand(char + next)) return undefined;
      index += 1;
    } else if (char === "|" && next !== "&") {
      if (!endCommand(char)) return undefined;
    } else if (char === ">" || (char === "&" && next === ">")) {
      if (redirectTarget) return undefined;
      if (char === ">" && inWord && !quoted && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else if (!endWord()) {
        return undefined;
      }
      let cursor = char === "&" ? index + 1 : index;
      const append = line[cursor + 1] === ">";
      if (append) cursor += 1;
      const following = line[cursor + 1];
      if (following === "&") {
        if (char === "&" || append) return undefined;
        const descriptor = /^(?:\d+|-)/.exec(line.slice(cursor + 2))?.[0];
        const end = cursor + 2 + (descriptor?.length ?? 0);
        if (descriptor === undefined || !/^(?:[ \t\n;|&>]|$)/.test(line.slice(end, end + 1))) {
          return undefined;
        }
        index = end - 1;
      } else if (following !== undefined && "<>|(!".includes(following)) {
        return undefined;
      } else {
        redirectTarget = true;
        index = cursor;
      }
      redirects += 1;
    } else if ("`$(){}&|<*?[".includes(char) || (char === "#" && !inWord)) {
      return undefined;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (!endWord() || redirectTarget) return undefined;
  if (words.length > 0) {
    commands.push({ words, redirects });
    dangling = false;
  } else if (redirects > 0) {
    return undefined;
  }
  return dangling || commands.length === 0 ? undefined : commands;
}

function ruleWords(target: string): ReadonlyArray<string> | undefined {
  const commands = splitCommandLine(target);
  return commands?.length === 1 && commands[0]!.redirects === 0 ? commands[0]!.words : undefined;
}

const programName = (word: string) => word.slice(word.lastIndexOf("/") + 1);

/** Reads agy's `settings.json` text. Malformed settings have no rules. */
export function parseAntigravityCommandRules(settingsJson: string): AntigravityCommandRules {
  const permissions = decodeAntigravityPermissions(settingsJson);
  if (permissions === undefined) return NO_ANTIGRAVITY_COMMAND_RULES;
  const allow: Array<ReadonlyArray<string>> = [];
  for (const entry of permissions.allow ?? []) {
    const target = /^command\((.*)\)$/s.exec(entry.trim())?.[1]?.trim();
    const words =
      target === undefined || target.startsWith("regex:") ? undefined : ruleWords(target);
    if (words !== undefined) allow.push(words);
  }
  const blockedPrograms = new Set<string>();
  let blockAll = false;
  // agy also refuses unsandboxed runs its `unsandboxed(...)` deny and ask rules cover.
  for (const entry of [...(permissions.deny ?? []), ...(permissions.ask ?? [])]) {
    const rule = entry.trim();
    if (rule !== "*" && !/^(?:command|unsandboxed)\b/.test(rule)) continue;
    const target = /^(?:command|unsandboxed)\((.*)\)$/s.exec(rule)?.[1]?.trim();
    const program =
      target === undefined || target.startsWith("regex:") || /[*?[]/.test(target)
        ? undefined
        : ruleWords(target)?.[0];
    if (program === undefined) blockAll = true;
    else blockedPrograms.add(programName(program));
  }
  return { allow, blockedPrograms, blockAll };
}

const WRAPPERS = new Set(["env", "lockf", "nice", "nohup", "timeout"]);
/** The lock `t3 run --queue heavy` takes. Agents also take it with `lockf` themselves. */
const HEAVY_JOBS_LOCK = "/tmp/heavy-jobs.lock";
const NICE_ADJUSTMENT = /^(?:-n|--adjustment=|-)[+-]?\d+$/;
const TIMEOUT_DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const ASSIGNMENT = /^[^= \t\n]+=/;
const IGNORED_ASSIGNMENT =
  /^(?:(?:LANG|LC_[A-Z]+)=[\w.@-]*$|(?:HEAVY_JOBS_LOCKED|VITEST_MAX_WORKERS)=\d+$)/;

/**
 * Locates `run` in a `t3` invocation after optional leading global flags. Returns `index` of `"run"`
 * plus `unknownLeading` if an unrecognized flag came before `"run"`, or undefined when not `t3 ... run`.
 */
function findT3RunSubcommand(
  words: ReadonlyArray<string>,
): { readonly index: number; readonly unknownLeading: boolean } | undefined {
  let index = 1;
  let unknownLeading = false;
  while (index < words.length) {
    const current = words[index] ?? "";
    if (current === "--") return undefined;
    if (current === "run") return { index, unknownLeading };
    if (current === "--log-level") {
      if ((words[index + 1] ?? "") === "" || words[index + 1]!.startsWith("-")) {
        unknownLeading = true;
        index += 1;
      } else {
        index += 2;
      }
      continue;
    }
    if (current.startsWith("--log-level=") && current.length > "--log-level=".length) {
      index += 1;
      continue;
    }
    if (current.startsWith("-")) {
      unknownLeading = true;
      index += 1;
      continue;
    }
    if (unknownLeading) {
      index += 1;
      continue;
    }
    // Reached another subcommand (such as `t3 status`, `t3 worktree`, `t3 thread`).
    return undefined;
  }
  return undefined;
}

/** True when `t3 ... run` is a pure `--status` inspection that executes no child command. */
function isT3HeavyStatusCommand(words: ReadonlyArray<string>): boolean {
  const found = findT3RunSubcommand(words);
  if (found === undefined || found.unknownLeading) return false;
  let index = found.index + 1;
  let hasHeavyQueue = false;
  let hasStatus = false;
  while (index < words.length) {
    const current = words[index] ?? "";
    if (current === "--status") {
      hasStatus = true;
      index += 1;
    } else if (current === "--json") {
      index += 1;
    } else if (current === "--queue") {
      if (words[index + 1] !== "heavy") return false;
      hasHeavyQueue = true;
      index += 2;
    } else if (current === "--queue=heavy") {
      hasHeavyQueue = true;
      index += 1;
    } else if (current === "--base-dir") {
      const next = words[index + 1] ?? "";
      if (next === "" || next.startsWith("-")) return false;
      index += 2;
    } else if (current.startsWith("--base-dir=") && current.length > "--base-dir=".length) {
      index += 1;
    } else {
      return false;
    }
  }
  return hasHeavyQueue && hasStatus;
}

const isWrapper = (program: string, words: ReadonlyArray<string>) =>
  WRAPPERS.has(program) ||
  (program === "t3" && findT3RunSubcommand(words) !== undefined && !isT3HeavyStatusCommand(words));

/** The command a wrapper runs, or undefined when the wrapper's options aren't ones it knows. */
function unwrap(
  words: ReadonlyArray<string>,
  skipAssignments: boolean,
): ReadonlyArray<string> | undefined {
  let index = 1;
  const at = (offset = 0) => words[index + offset] ?? "";
  switch (programName(words[0] ?? "")) {
    case "env":
      for (;;) {
        if (["-", "-i", "--ignore-environment"].includes(at()) || /^--unset=./.test(at())) {
          index += 1;
        } else if (at() === "-u" && at(1) !== "") {
          index += 2;
        } else {
          break;
        }
      }
      if (skipAssignments) while (at().includes("=")) index += 1;
      break;
    case "lockf":
      // Without -k, lockf deletes the lock file afterwards.
      if (at() !== "-k" || at(1) !== HEAVY_JOBS_LOCK) return undefined;
      index += 2;
      break;
    case "nice":
      if (at() === "-n" && /^[+-]?\d+$/.test(at(1))) index += 2;
      else if (NICE_ADJUSTMENT.test(at())) index += 1;
      break;
    case "timeout":
      for (;;) {
        if (["--foreground", "--preserve-status", "-v", "--verbose"].includes(at())) {
          index += 1;
        } else if ((at() === "-s" || at() === "-k") && at(1) !== "") {
          index += 2;
        } else if (/^--(?:signal|kill-after)=./.test(at())) {
          index += 1;
        } else {
          break;
        }
      }
      if (!TIMEOUT_DURATION.test(at())) return undefined;
      index += 1;
      break;
    case "t3": {
      const found = findT3RunSubcommand(words);
      if (found === undefined || found.unknownLeading) return undefined;
      index = found.index + 1;
      let hasHeavyQueue = false;
      for (;;) {
        const current = at();
        if (current === "--") {
          index += 1;
          break;
        }
        if (current === "--fg") {
          // effect/cli reads a following boolean literal (such as `true`) as `--fg`'s value.
          if (!at(1).startsWith("-")) return undefined;
          index += 1;
        } else if (current === "--queue") {
          if (at(1) !== "heavy") return undefined;
          hasHeavyQueue = true;
          index += 2;
        } else if (current === "--queue=heavy") {
          hasHeavyQueue = true;
          index += 1;
        } else if (current === "--base-dir") {
          if (at(1) === "" || at(1).startsWith("-")) return undefined;
          index += 2;
        } else if (current.startsWith("--base-dir=") && current.length > "--base-dir=".length) {
          index += 1;
        } else if (current.startsWith("-")) {
          return undefined;
        } else {
          break;
        }
      }
      if (!hasHeavyQueue) return undefined;
      break;
    }
  }
  const inner = words.slice(index);
  return inner.length > 0 && !inner[0]!.startsWith("-") ? inner : undefined;
}

function dropLeading(words: ReadonlyArray<string>, pattern: RegExp): ReadonlyArray<string> {
  const start = words.findIndex((word) => !pattern.test(word));
  return start < 0 ? [] : words.slice(start);
}

/** The command allow rules see: ignored assignments and transparent wrappers removed. */
function allowedCommand(words: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  let command: ReadonlyArray<string> | undefined = dropLeading(words, IGNORED_ASSIGNMENT);
  while (command !== undefined && isWrapper(command[0] ?? "", command)) {
    const inner: ReadonlyArray<string> | undefined = unwrap(command, false);
    if (inner === undefined) return undefined;
    // Only env reads assignments. After any other wrapper, `NAME=value` is the program it runs.
    if (command[0] !== "env" && ASSIGNMENT.test(inner[0]!)) return undefined;
    command = dropLeading(inner, IGNORED_ASSIGNMENT);
  }
  return command;
}

/** `git -C <dir>` is `cd <dir> && git`. Other global options stay, since some run programs. */
function withoutGitDirectory(command: ReadonlyArray<string>): ReadonlyArray<string> {
  let index = 1;
  if (command[0] === "git") while (command[index] === "-C") index += 2;
  return index === 1 ? command : ["git", ...command.slice(index)];
}

/** Every program the command runs, wrappers included, by basename. */
function programsOf(words: ReadonlyArray<string>): ReadonlyArray<string> {
  const programs: Array<string> = [];
  let command: ReadonlyArray<string> | undefined = dropLeading(words, ASSIGNMENT);
  while (command !== undefined && command.length > 0) {
    const program = programName(command[0]!);
    programs.push(program);
    const inner: ReadonlyArray<string> | undefined = isWrapper(program, command)
      ? unwrap(command, true)
      : undefined;
    command = inner === undefined ? undefined : dropLeading(inner, ASSIGNMENT);
  }
  return programs;
}

/** Whether `--name` or an unambiguous abbreviation of it, as getopt accepts, is one of `names`. */
const abbreviates = (word: string, names: ReadonlyArray<string>) => {
  const name = /^--([^=]{2,})/.exec(word)?.[1];
  return name !== undefined && names.some((option) => option.startsWith(name));
};

const RUNS_PROGRAM_OPTIONS = ["exec", "exec-path", "upload-pack", "receive-pack"];
const TAR_RUNS_PROGRAM_OPTIONS = [
  "checkpoint-action",
  "info-script",
  "new-volume-script",
  "to-command",
  "use-compress-program",
];
const FIND_RUNS_PROGRAM = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);
const GIT_SUBCOMMANDS_RUNNING_PROGRAMS = new Set([
  "bisect",
  "config",
  "filter-branch",
  "hook",
  "instaweb",
  "send-email",
  "submodule",
]);
const GIT_SUBCOMMAND_RUNS_PROGRAM = new Map([
  ["clone", (arg: string) => /^-[A-Za-z]*[cu]/.test(arg) || abbreviates(arg, ["config"])],
  ["difftool", (arg: string) => /^-[A-Za-z]*x/.test(arg) || abbreviates(arg, ["extcmd"])],
  ["ls-remote", (arg: string) => /^-[A-Za-z]*u/.test(arg)],
  ["rebase", (arg: string) => /^-[A-Za-z]*x/.test(arg)],
]);

function gitRunsProgram(args: ReadonlyArray<string>): boolean {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    if (args[index]!.startsWith("-c") || abbreviates(args[index]!, ["config-env"])) return true;
    index += GIT_OPTIONS_WITH_VALUE.has(args[index]!) ? 2 : 1;
  }
  const subcommand = args[index] ?? "";
  const runsProgram = GIT_SUBCOMMAND_RUNS_PROGRAM.get(subcommand);
  return (
    GIT_SUBCOMMANDS_RUNNING_PROGRAMS.has(subcommand) ||
    (runsProgram !== undefined && args.slice(index + 1).some(runsProgram))
  );
}

/** Options that make an allowed program run another one the line doesn't name. */
function runsOtherProgram(command: ReadonlyArray<string>): boolean {
  const args = command.slice(1);
  switch (programName(command[0] ?? "")) {
    case "git":
      return gitRunsProgram(args);
    case "rsync":
      return args.some((arg) => /^-[A-Za-z]*e/.test(arg) || abbreviates(arg, ["rsh"]));
    case "tar":
      return args.some(
        (arg, index) =>
          (index === 0 ? /^-?[A-Za-z]*[FI]/ : /^-[A-Za-z]*[FI]/).test(arg) ||
          abbreviates(arg, TAR_RUNS_PROGRAM_OPTIONS),
      );
    case "t3": {
      const found = findT3RunSubcommand(command);
      return found !== undefined && !isT3HeavyStatusCommand(command);
    }
    case "wt":
      // `wt heavy` runs arbitrary inner commands, so a `command(wt)` rule cannot allow it.
      return args[0] === "heavy";
    default:
      return false;
  }
}

const startsWithWords = (words: ReadonlyArray<string>, prefix: ReadonlyArray<string>) =>
  prefix.length <= words.length && prefix.every((word, index) => words[index] === word);

function commandAllowed(rules: AntigravityCommandRules, words: ReadonlyArray<string>): boolean {
  if (programsOf(words).some((program) => rules.blockedPrograms.has(program))) return false;
  if (
    words.some((word) => FIND_RUNS_PROGRAM.has(word) || abbreviates(word, RUNS_PROGRAM_OPTIONS))
  ) {
    return false;
  }
  if (words.length === 2 && words[0] === "cd" && !words[1]!.startsWith("-")) return true;
  const command = allowedCommand(words);
  if (command === undefined || runsOtherProgram(dropLeading(command, ASSIGNMENT))) return false;
  const inDirectory = withoutGitDirectory(command);
  return rules.allow.some(
    (rule) => startsWithWords(command, rule) || startsWithWords(inDirectory, rule),
  );
}

/**
 * Whether agy's rules allow every command in the line: after `cd`, ignored assignments, wrappers,
 * and `git -C`, each starts with an allow rule's words and runs no program a deny or ask rule names.
 * Other leading assignments must be in the rule. `t3Launchers`, the paths of T3 Code's own `t3`
 * launcher, count as `t3`; any other path to a `t3` never does.
 */
export function antigravityCommandRulesAllow(
  rules: AntigravityCommandRules,
  commandLine: string,
  t3Launchers: ReadonlyArray<string> = [],
): boolean {
  if (rules.blockAll || rules.allow.length === 0) return false;
  // T3's copy of a long tracked command ends in this marker instead of the rest of the line.
  if (commandLine.includes("[Command truncated]")) return false;
  const commands = splitCommandLine(commandLine);
  return (
    commands !== undefined &&
    commands.every(({ words }) =>
      commandAllowed(
        rules,
        words.map((word) => (t3Launchers.includes(word) ? "t3" : word)),
      ),
    )
  );
}

const HEAVY_SCRIPT = /^(?:[\w-]+:)?(?:test|build|check|typecheck|lint|validate)(?::[\w:.-]*)?$/;
const PACKAGE_MANAGERS = new Set(["pnpm", "npm", "yarn", "bun", "vp", "turbo", "nx"]);
const PACKAGE_MANAGER_CHORES = new Set([
  "add",
  "i",
  "install",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "why",
  "info",
  "view",
  "outdated",
  "list",
  "ls",
  "link",
  "unlink",
  "create",
  "init",
]);
const TEST_RUNNERS = new Set(["vitest", "jest"]);
const TYPECHECKERS = new Set(["tsc", "tsgo", "effect-tsgo"]);
const PASS_THROUGH = new Set(["env", "nohup", "time", "npx", "bunx"]);
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rs|go)$/;
const MAX_TARGETED_FILES = 2;

interface RoughCommand {
  readonly words: ReadonlyArray<string>;
  /** Where the command's first word starts in the line. */
  readonly start: number;
}

/**
 * The line's commands as words, split at unquoted `;`, `&`, `|`, and newlines. Scanning stops at
 * an unquoted `<<`, since a here-doc's body is text, not commands.
 */
function roughCommands(line: string): ReadonlyArray<RoughCommand> {
  const commands: Array<RoughCommand> = [];
  let words: Array<string> = [];
  let start = 0;
  let word: string | undefined;
  let quote: string | undefined;
  const begin = (index: number) => {
    if (words.length === 0 && word === undefined) start = index;
  };
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push({ words, start });
    words = [];
  };
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"') word += line[++index] ?? "";
      else word += char;
    } else if (char === "<" && line[index + 1] === "<") {
      break;
    } else if (char === "'" || char === '"') {
      begin(index);
      quote = char;
      word ??= "";
    } else if (char === "\\") {
      begin(index);
      word = (word ?? "") + (line[++index] ?? "");
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (
      char === ";" ||
      char === "\n" ||
      char === "|" ||
      // `2>&1` and `&>` are redirects, not separators.
      (char === "&" && line[index - 1] !== ">" && line[index + 1] !== ">")
    ) {
      endCommand();
    } else {
      begin(index);
      word = (word ?? "") + char;
    }
  }
  endCommand();
  return commands;
}

const namesHeavyQueue = (args: ReadonlyArray<string>) =>
  args.some(
    (arg, index) => arg === "--queue=heavy" || (arg === "--queue" && args[index + 1] === "heavy"),
  );

/** The command under wrappers that run it unchanged; undefined when the heavy queue wraps it. */
function unwrapForHeavyCheck(words: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  let rest = dropLeading(words, ASSIGNMENT);
  for (;;) {
    const program = programName(rest[0] ?? "");
    const args = rest.slice(1);
    if (program === "lockf" && args[0] === "-k" && args[1] === HEAVY_JOBS_LOCK) return undefined;
    if (program === "lockf") {
      rest = dropLeading(args, /^-/).slice(1);
    } else if (program === "t3" && args[0] === "run") {
      if (namesHeavyQueue(args)) return undefined;
      const separator = args.indexOf("--");
      rest = separator < 0 ? [] : args.slice(separator + 1);
    } else if (PASS_THROUGH.has(program)) {
      rest = dropLeading(dropLeading(args, /^-/), ASSIGNMENT);
    } else if (program === "nice" || program === "timeout") {
      rest = dropLeading(args, /^(?:-.*|[+-]?\d+(?:\.\d+)?[smhd]?)$/);
    } else if (PACKAGE_MANAGERS.has(program) && ["exec", "dlx", "x"].includes(args[0] ?? "")) {
      rest = dropLeading(args.slice(1), /^-/);
    } else {
      return rest;
    }
  }
}

const INFO_FLAGS = new Set(["--version", "-v", "--help", "-h"]);

function isHeavy(words: ReadonlyArray<string>): boolean {
  const program = programName(words[0] ?? "");
  const args = words.slice(1);
  const operands = args.filter((arg) => !arg.startsWith("-"));
  if (args.some((arg) => INFO_FLAGS.has(arg))) return false;
  if (TEST_RUNNERS.has(program)) return operands[0] !== "list";
  if (TYPECHECKERS.has(program)) {
    return args.some((arg) => arg === "--noEmit" || arg === "-b" || arg === "--build");
  }
  if (PACKAGE_MANAGERS.has(program)) {
    if (operands.some((arg) => PACKAGE_MANAGER_CHORES.has(arg))) return false;
    return operands.some(
      (arg) =>
        HEAVY_SCRIPT.test(arg) ||
        TEST_RUNNERS.has(arg) ||
        TYPECHECKERS.has(arg) ||
        (program === "nx" && (arg === "run-many" || arg === "affected")),
    );
  }
  switch (program) {
    case "ng":
      return ["test", "t", "build", "b"].includes(operands[0] ?? "");
    case "next":
      return operands[0] === "build";
    case "make":
      return operands.some((arg) => /^(?:check|test)(?:[-:_].*)?$/.test(arg));
    case "cargo":
      return operands[0] === "build" || operands[0] === "test";
    default:
      return false;
  }
}

function isUnqueuedHeavy(command: ReadonlyArray<string>): boolean {
  const words = unwrapForHeavyCheck(command);
  if (words === undefined || words.length === 0 || !isHeavy(words)) return false;
  // Runners also take the file as a flag value, as in `ng test --include=src/a.spec.ts`.
  const files = words
    .slice(1)
    .map((arg) => (arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg))
    .filter((arg) => !arg.startsWith("-") && SOURCE_FILE.test(arg));
  return files.length === 0 || files.length > MAX_TARGETED_FILES;
}

/**
 * Whether the line runs a full test suite, build, typecheck, or lint outside the heavy queue: not
 * under `t3 run --queue heavy`, `lockf -k /tmp/heavy-jobs.lock`, or `HEAVY_JOBS_LOCKED=1`. A run
 * that names one or two source files is targeted. A rough matcher for agent commands, not a parser.
 */
export function antigravityUnqueuedHeavyCommand(commandLine: string): boolean {
  const commands = roughCommands(commandLine);
  if (commands.some(({ words }) => words.includes("HEAVY_JOBS_LOCKED=1"))) return false;
  return commands.some(({ words }) => isUnqueuedHeavy(words));
}

const HEAVY_LINE_HELPERS = new Set(["cd", "head", "tail", "grep", "tee"]);

/**
 * The line with `<t3Command> run --queue heavy --` in front of each heavy command, when the line is
 * only heavy commands plus `cd` and output filters. Undefined otherwise: agy may have flagged the
 * line for its other commands, so it is no line to suggest rerunning.
 */
export function antigravityHeavyQueueRerun(
  commandLine: string,
  t3Command = "t3",
): string | undefined {
  if (!antigravityUnqueuedHeavyCommand(commandLine)) return undefined;
  const commands = roughCommands(commandLine);
  if (
    commands.some(
      ({ words }) =>
        !isUnqueuedHeavy(words) && !HEAVY_LINE_HELPERS.has(programName(words[0] ?? "")),
    )
  ) {
    return undefined;
  }
  let rerun = commandLine.trim();
  const offset = commandLine.length - commandLine.trimStart().length;
  for (const { words, start } of commands.toReversed()) {
    if (!isUnqueuedHeavy(words)) continue;
    // `t3 run` takes a program, so leading assignments go through `env`.
    const prefix = `${t3Command} run --queue heavy -- ${ASSIGNMENT.test(words[0] ?? "") ? "env " : ""}`;
    rerun = `${rerun.slice(0, start - offset)}${prefix}${rerun.slice(start - offset)}`;
  }
  return rerun;
}
