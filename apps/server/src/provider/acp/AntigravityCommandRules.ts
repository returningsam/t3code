import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The `permissions` command rules from agy's `settings.json`, as words to prefix-match. */
export interface AntigravityCommandRules {
  readonly allow: ReadonlyArray<ReadonlyArray<string>>;
  readonly allowAll: boolean;
  /** Deny and ask rules. agy ranks both above allow. */
  readonly block: ReadonlyArray<ReadonlyArray<string>>;
  /** A deny or ask rule T3 cannot evaluate, such as `regex:`, blocks every command. */
  readonly blockAll: boolean;
}

export const NO_ANTIGRAVITY_COMMAND_RULES: AntigravityCommandRules = {
  allow: [],
  allowAll: false,
  block: [],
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

interface SimpleCommand {
  readonly words: ReadonlyArray<string>;
  readonly redirects: number;
}

const plainDollar = (next: string | undefined, quoted: boolean) =>
  next === undefined || /[A-Za-z_\s]/.test(next) || (quoted ? next === '"' : /[;|&<>]/.test(next));

/**
 * Splits a POSIX command line into its simple commands at `;`, newlines, `&&`, `||`, and `|`.
 * Undefined for anything that can run a command its words don't show, such as substitution,
 * subshells, braces, and here-docs, or that this reader doesn't follow.
 */
function splitCommandLine(line: string): ReadonlyArray<SimpleCommand> | undefined {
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
      if (/^\/dev\/(?:tcp|udp)\//.test(word)) return false;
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
        if (inner === undefined || inner === "`") return undefined;
        if (inner === '"') break;
        const escaped = line[cursor + 1];
        if (inner === "\\" && escaped !== undefined && '$`"\\\n'.includes(escaped)) {
          if (escaped !== "\n") word += escaped;
          cursor += 2;
          continue;
        }
        if (inner === "$" && !plainDollar(escaped, true)) return undefined;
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
    } else if (char === "$") {
      if (!plainDollar(next, false)) return undefined;
      word += char;
      inWord = true;
    } else if (char === " " || char === "\t") {
      if (!endWord()) return undefined;
    } else if (char === "\n" || char === ";") {
      if (!endCommand(char)) return undefined;
    } else if ((char === "&" || char === "|") && next === char) {
      if (!endCommand(char + next)) return undefined;
      index += 1;
    } else if (char === "|" && next !== "&") {
      if (!endCommand(char)) return undefined;
    } else if (char === "<" || char === ">" || (char === "&" && next === ">")) {
      if (redirectTarget) return undefined;
      if (char !== "&" && inWord && !quoted && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else if (!endWord()) {
        return undefined;
      }
      let cursor = char === "&" ? index + 1 : index;
      const append = line[cursor] === ">" && line[cursor + 1] === ">";
      if (append) cursor += 1;
      const following = line[cursor + 1];
      if (following !== undefined && "<>|(".includes(following)) return undefined;
      if (following === "&") {
        if (char === "&" || append) return undefined;
        const descriptor = /^(?:\d+|-)/.exec(line.slice(cursor + 2))?.[0];
        const end = cursor + 2 + (descriptor?.length ?? 0);
        if (descriptor === undefined || !/^(?:[\s;|&<>]|$)/.test(line.slice(end, end + 1))) {
          return undefined;
        }
        index = end - 1;
      } else {
        redirectTarget = true;
        index = cursor;
      }
      redirects += 1;
    } else if ("`(){}&|\r".includes(char) || (char === "#" && !inWord)) {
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

/** Reads agy's `settings.json` text. Malformed settings have no rules. */
export function parseAntigravityCommandRules(settingsJson: string): AntigravityCommandRules {
  const permissions = Option.getOrUndefined(decodeAgySettings(settingsJson))?.permissions;
  if (permissions === undefined) return NO_ANTIGRAVITY_COMMAND_RULES;
  const allow: Array<ReadonlyArray<string>> = [];
  const block: Array<ReadonlyArray<string>> = [];
  let allowAll = false;
  let blockAll = false;
  for (const entry of permissions.allow ?? []) {
    const target = /^command\((.*)\)$/s.exec(entry.trim())?.[1]?.trim();
    if (target === "*") {
      allowAll = true;
    } else if (target !== undefined && !target.startsWith("regex:")) {
      const words = ruleWords(target);
      if (words !== undefined) allow.push(words);
    }
  }
  // agy also refuses unsandboxed runs its `unsandboxed(...)` deny and ask rules cover.
  for (const entry of [...(permissions.deny ?? []), ...(permissions.ask ?? [])]) {
    const target = /^(?:command|unsandboxed)\((.*)\)$/s.exec(entry.trim())?.[1]?.trim();
    if (target === undefined) continue;
    const words = target === "*" || target.startsWith("regex:") ? undefined : ruleWords(target);
    if (words === undefined) blockAll = true;
    else block.push(words);
  }
  return { allow, allowAll, block, blockAll };
}

/** A missing or unreadable file has no rules. */
export const readAntigravityCommandRules = Effect.fn("readAntigravityCommandRules")(function* (
  settingsPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(settingsPath).pipe(
    Effect.map(parseAntigravityCommandRules),
    Effect.orElseSucceed(() => NO_ANTIGRAVITY_COMMAND_RULES),
  );
});

const WRAPPERS = new Set(["env", "nice", "nohup", "timeout"]);
const NICE_ADJUSTMENT = /^(?:-n|--adjustment=|-)[+-]?\d+$/;
const TIMEOUT_DURATION = /^\d+(?:\.\d+)?[smhd]?$/;

/** The command a wrapper runs, or undefined when the wrapper's options aren't ones it knows. */
function unwrap(words: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  let index = 1;
  const at = (offset = 0) => words[index + offset] ?? "";
  switch (words[0]) {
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
  }
  const inner = words.slice(index);
  return inner.length > 0 && !inner[0]!.startsWith("-") ? inner : undefined;
}

function innerCommand(words: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  let command: ReadonlyArray<string> | undefined = words;
  while (command !== undefined && WRAPPERS.has(command[0]!)) command = unwrap(command);
  return command;
}

function withoutAssignments(words: ReadonlyArray<string>): ReadonlyArray<string> {
  const start = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  return start < 0 ? [] : words.slice(start);
}

/** Every reading a deny rule might name: as written, without leading assignments, unwrapped. */
function commandForms(words: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> {
  const forms: Array<ReadonlyArray<string>> = [];
  let command: ReadonlyArray<string> | undefined = words;
  while (command !== undefined) {
    const bare = withoutAssignments(command);
    forms.push(command, bare);
    command = WRAPPERS.has(bare[0] ?? "") ? unwrap(bare) : undefined;
  }
  return forms;
}

const RUNS_PROGRAM_OPTION =
  /^(?:--(?:exec|exec-path|upload-pack|receive-pack|config-env|to-command|use-compress-program|rsh|checkpoint-action)(?:=|$)|-(?:exec|execdir|ok|okdir)$)/;
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);
const GIT_SUBCOMMAND_RUNS_PROGRAM = new Map([
  ["clone", /^(?:-[A-Za-z]*[cu]|--config(?:=|$))/],
  ["difftool", /^(?:-[A-Za-z]*x|--extcmd(?:=|$))/],
  ["ls-remote", /^-[A-Za-z]*u/],
  ["rebase", /^-[A-Za-z]*x/],
]);

function gitRunsProgram(words: ReadonlyArray<string>): boolean {
  if (words[0] !== "git") return false;
  let index = 1;
  while (words[index]?.startsWith("-")) {
    if (words[index]!.startsWith("-c")) return true;
    index += GIT_OPTIONS_WITH_VALUE.has(words[index]!) ? 2 : 1;
  }
  const option = GIT_SUBCOMMAND_RUNS_PROGRAM.get(words[index] ?? "");
  return option !== undefined && words.slice(index + 1).some((word) => option.test(word));
}

const startsWithWords = (words: ReadonlyArray<string>, prefix: ReadonlyArray<string>) =>
  prefix.length <= words.length && prefix.every((word, index) => words[index] === word);

/**
 * Whether agy's rules allow every command in the line: each one, after transparent wrappers,
 * starts with the words of an allow rule, and no deny or ask rule names it. Leading `NAME=value`
 * assignments stay part of the command, so only a rule that starts with them allows it.
 */
export function antigravityCommandRulesAllow(
  rules: AntigravityCommandRules,
  commandLine: string,
): boolean {
  if (rules.blockAll || (!rules.allowAll && rules.allow.length === 0)) return false;
  const commands = splitCommandLine(commandLine);
  return (
    commands !== undefined &&
    commands.every(({ words }) => {
      const command = innerCommand(words);
      const forms = commandForms(words);
      return (
        command !== undefined &&
        !words.some((word) => RUNS_PROGRAM_OPTION.test(word)) &&
        !forms.some(
          (form) => gitRunsProgram(form) || rules.block.some((rule) => startsWithWords(form, rule)),
        ) &&
        (rules.allowAll || rules.allow.some((rule) => startsWithWords(command, rule)))
      );
    })
  );
}
