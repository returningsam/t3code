// agy runs as `agy --input-format stream-json --output-format stream-json -p=`. Each stdin line
// starts a turn. Stdout is NDJSON (`init`, `step_update`, `result`); agy prints some errors as
// plain text, so lines that are not JSON events are skipped.
import {
  type ModelCapabilities,
  type ModelSelection,
  type RuntimeMode,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Runs the model configured in agy itself. Never passed to `--model`. */
export const AGY_DEFAULT_MODEL = "default";
const AGY_EFFORT_OPTION = "effort";

const AgyUsage = Schema.Struct({
  input_tokens: Schema.optional(Schema.Number),
  output_tokens: Schema.optional(Schema.Number),
  thinking_tokens: Schema.optional(Schema.Number),
  cache_read_tokens: Schema.optional(Schema.Number),
});
export type AgyUsage = typeof AgyUsage.Type;

const AgyInitEvent = Schema.Struct({
  event: Schema.Literal("init"),
  conversation_id: Schema.String,
});

const AgyStepUpdateEvent = Schema.Struct({
  event: Schema.Literal("step_update"),
  step_update: Schema.Struct({
    step_index: Schema.Number,
    state: Schema.String,
    step_type: Schema.String,
    text_delta: Schema.optional(Schema.String),
    tool_name: Schema.optional(Schema.String),
    tool_info: Schema.optional(
      Schema.Struct({
        parameters: Schema.optional(Schema.Unknown),
        output: Schema.optional(Schema.String),
        error: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })),
      }),
    ),
    usage: Schema.optional(AgyUsage),
  }),
});
export type AgyStepUpdate = (typeof AgyStepUpdateEvent.Type)["step_update"];

const AgyDeniedAction = Schema.Struct({
  action: Schema.optional(Schema.String),
  display_name: Schema.optional(Schema.String),
});
export type AgyDeniedAction = typeof AgyDeniedAction.Type;

const AgyResultEvent = Schema.Struct({
  event: Schema.Literal("result"),
  result: Schema.Struct({
    conversation_id: Schema.optional(Schema.String),
    status: Schema.String,
    error: Schema.optional(Schema.String),
    denied_actions: Schema.optional(Schema.Array(AgyDeniedAction)),
  }),
});
export type AgyResult = (typeof AgyResultEvent.Type)["result"];

export const AgyEvent = Schema.Union([AgyInitEvent, AgyStepUpdateEvent, AgyResultEvent]);
export type AgyEvent = typeof AgyEvent.Type;

const decodeAgyEventLine = Schema.decodeUnknownOption(Schema.fromJsonString(AgyEvent));

/** One stdout line as an agy event, or `undefined` for plain text and unknown events. */
export const parseAgyEvent = (line: string): AgyEvent | undefined =>
  Option.getOrUndefined(decodeAgyEventLine(line));

const AgyUserInput = Schema.Struct({
  event: Schema.Literal("user"),
  message: Schema.Struct({
    role: Schema.Literal("user"),
    content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
  }),
});
const encodeAgyUserInput = Schema.encodeSync(Schema.fromJsonString(AgyUserInput));

/** The stdin line that starts a turn. agy accepts only text content blocks. */
export const agyUserMessageLine = (text: string): string =>
  `${encodeAgyUserInput({
    event: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;

/** Everything about a process that is fixed at launch, apart from the conversation. */
export interface AgyLaunch {
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly runtimeMode: RuntimeMode;
}

export const agyLaunchKey = (launch: AgyLaunch): string =>
  [launch.model ?? "", launch.effort ?? "", launch.runtimeMode].join("\0");

export function agyLaunchArgs(launch: AgyLaunch, conversationId?: string): Array<string> {
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    ...(conversationId === undefined ? [] : ["--conversation", conversationId]),
    ...(launch.model === undefined ? [] : ["--model", launch.model]),
    ...(launch.effort === undefined ? [] : ["--effort", launch.effort]),
    ...(launch.runtimeMode === "full-access" ? ["--dangerously-skip-permissions"] : []),
    // A bare `-p` takes the next flag as the prompt. `-p=` leaves the prompt
    // empty so turns come from stdin.
    "-p=",
  ];
}

export function resolveAgyLaunch(input: {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly models: ReadonlyArray<ServerProviderModel>;
}): AgyLaunch {
  const model =
    input.modelSelection.model === AGY_DEFAULT_MODEL ? undefined : input.modelSelection.model;
  return {
    model,
    effort:
      model === undefined
        ? undefined
        : resolveAgyEffort(
            input.models.find((entry) => entry.slug === model),
            input.modelSelection,
          ),
    runtimeMode: input.runtimeMode,
  };
}

/**
 * The selected effort when the model offers it, else the model's default
 * effort. A model missing from the list, such as before agy's models load,
 * keeps any valid selected effort.
 */
function resolveAgyEffort(
  model: ServerProviderModel | undefined,
  modelSelection: ModelSelection,
): string | undefined {
  const selected = getModelSelectionStringOptionValue(modelSelection, AGY_EFFORT_OPTION);
  if (model === undefined) {
    return AGY_EFFORT_LEVELS.find((level) => level === selected);
  }
  const descriptor = model.capabilities?.optionDescriptors?.find(
    (candidate) => candidate.id === AGY_EFFORT_OPTION,
  );
  if (descriptor?.type !== "select") return undefined;
  return (
    descriptor.options.find((option) => option.id === selected)?.id ??
    descriptor.options.find((option) => option.isDefault)?.id ??
    descriptor.options[0]?.id
  );
}

const AGY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
type AgyEffortLevel = (typeof AGY_EFFORT_LEVELS)[number];
const AGY_EFFORT_LABELS: Record<AgyEffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const EMPTY_AGY_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

/**
 * agy lists each effort of a model as its own entry, such as
 * `opus-5.5-high` named `Claude Opus 5.5 (High)`, and runs it as
 * `--model opus-5.5 --effort high`. An entry is an effort variant only when
 * both its slug and its name carry the same level.
 */
function agyEffortVariant(slug: string, name: string) {
  const [, baseName = "", label = ""] = /^(.*\S)\s+\(([^)]+)\)$/.exec(name) ?? [];
  const normalized = label.toLowerCase().replace(/[\s_-]/g, "");
  const level = AGY_EFFORT_LEVELS.find(
    (candidate) =>
      candidate === normalized || (candidate === "xhigh" && normalized === "extrahigh"),
  );
  if (level === undefined || !slug.endsWith(`-${level}`)) return undefined;
  const base = slug.slice(0, -(level.length + 1));
  return base.length === 0 ? undefined : { base, name: baseName, level };
}

/** Models from `agy models`, which prints one `slug<TAB>name` line per model. */
export function parseAgyModels(output: string): ReadonlyArray<ServerProviderModel> {
  const entries: Array<
    | { readonly slug: string; readonly name: string }
    | { readonly slug: string; readonly name: string; readonly levels: Array<AgyEffortLevel> }
  > = [];
  const groups = new Map<string, { readonly levels: Array<AgyEffortLevel> }>();
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const slug = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim() || slug;
    if (slug.length === 0) continue;
    const variant = agyEffortVariant(slug, name);
    if (variant === undefined) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      entries.push({ slug, name });
      continue;
    }
    const group = groups.get(variant.base);
    if (group !== undefined) {
      if (!group.levels.includes(variant.level)) group.levels.push(variant.level);
      continue;
    }
    if (seen.has(variant.base)) continue;
    seen.add(variant.base);
    const levels = [variant.level];
    groups.set(variant.base, { levels });
    entries.push({ slug: variant.base, name: variant.name, levels });
  }
  return entries.map((entry): ServerProviderModel => {
    if (!("levels" in entry)) {
      return {
        slug: entry.slug,
        name: entry.name,
        isCustom: false,
        capabilities: EMPTY_AGY_MODEL_CAPABILITIES,
      };
    }
    const levels = AGY_EFFORT_LEVELS.filter((level) => entry.levels.includes(level));
    const defaultLevel = levels.includes("high") ? "high" : entry.levels[0];
    return {
      slug: entry.slug,
      name: entry.name,
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: AGY_EFFORT_OPTION,
            label: "Effort",
            type: "select",
            options: levels.map((level) => ({
              id: level,
              label: AGY_EFFORT_LABELS[level],
              ...(level === defaultLevel ? { isDefault: true } : {}),
            })),
          },
        ],
      }),
    };
  });
}

/** Maps display names from `agy models` to the collapsed model slug used by T3 Code. */
export function parseAgyModelNameMap(output: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const slug = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim();
    if (slug.length === 0 || name.length === 0) continue;
    const variant = agyEffortVariant(slug, name);
    const resolvedSlug = variant?.base ?? slug;
    if (!map.has(name)) map.set(name, resolvedSlug);
    if (variant !== undefined && !map.has(variant.name)) map.set(variant.name, resolvedSlug);
  }
  return map;
}

export const AGY_SIGNED_OUT_MESSAGE =
  "agy is not signed in. Run `agy` in a terminal on this machine to sign in.";

/** Whether agy output says it has no signed-in account. */
export const isAgySignedOutOutput = (output: string): boolean =>
  /please sign in|not signed in|not logged in|authentication (?:required|failed)/i.test(output);

/** Tells the user what agy blocked, since print mode cannot ask for approval. */
export function agyDeniedActionsNotice(
  actions: ReadonlyArray<AgyDeniedAction>,
  options: { readonly suggestFullAccess: boolean },
): string | undefined {
  const names = [
    ...new Set(
      actions.flatMap((action) => {
        const name = action.display_name?.trim() || action.action?.trim();
        return name ? [name] : [];
      }),
    ),
  ];
  if (names.length === 0) return undefined;
  const blocked = `agy blocked ${names.join(", ")}: it cannot ask for approval when T3 Code runs it.`;
  return options.suggestFullAccess
    ? `${blocked} Full access allows these actions, or add allow rules to agy's settings.`
    : blocked;
}

/** Conversation-level slash commands handled inside agy's stream-json session. */
export const AGY_PROMPT_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [
  {
    ...COMPACT_SLASH_COMMAND,
    input: { hint: "Optional instructions" },
  },
  {
    name: "goal",
    description: "Run until the specified goal is completely finished",
  },
  {
    name: "schedule",
    description: "Run an instruction on a recurring schedule or as a one-time timer",
  },
  {
    name: "browser",
    description: "Invoke a browser agent for web tasks",
  },
  {
    name: "plan",
    description: "Plan carefully before executing a task",
  },
  {
    name: "grill-me",
    description: "Interview me to align on a plan",
  },
  {
    name: "learn",
    description: "Reflect on recent successes or corrections to capture reusable skills or rules",
  },
];

// T3 Code owns these commands in the composer; advertising them would duplicate or mutate global agy state.
const T3_OWNED_SLASH_COMMANDS = new Set(["model", "clear", "btw", "side"]);
const PROMPT_SLASH_COMMAND_NAMES = new Set(
  AGY_PROMPT_SLASH_COMMANDS.map((command) => command.name.toLowerCase()),
);

export interface AgyCliCommand {
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly description?: string;
}

const DEFAULT_AGY_CLI_COMMANDS: ReadonlyArray<AgyCliCommand> = [
  { name: "agents", aliases: [], description: "List available custom agents" },
  { name: "changelog", aliases: [], description: "Show release notes and changes" },
  { name: "config", aliases: ["settings"], description: "Open settings panel" },
  { name: "credits", aliases: [], description: "Show remaining G1 credits and purchase link" },
  { name: "effort", aliases: [], description: "Set the reasoning effort" },
  { name: "help", aliases: [], description: "Show available commands and keybindings" },
  { name: "hooks", aliases: [], description: "Manage hook configurations for tool events" },
  { name: "permissions", aliases: [], description: "Manage tool permissions" },
  {
    name: "plugin",
    aliases: [],
    description: "Manage, discover, install, uninstall, enable, and disable plugins",
  },
  { name: "skills", aliases: [], description: "List available skills" },
  { name: "usage", aliases: ["quota"], description: "View model quota usage" },
];

export function buildAgyCliCommandNames(
  cliCommands: ReadonlyArray<AgyCliCommand> = DEFAULT_AGY_CLI_COMMANDS,
): ReadonlySet<string> {
  const names = new Set<string>();
  const isExcluded = (name: string) =>
    T3_OWNED_SLASH_COMMANDS.has(name) || PROMPT_SLASH_COMMAND_NAMES.has(name);
  for (const command of cliCommands) {
    const canonical = command.name.trim().toLowerCase();
    if (canonical.length === 0 || isExcluded(canonical)) continue;
    names.add(canonical);
    for (const alias of command.aliases) {
      const normalized = alias.trim().toLowerCase();
      if (normalized.length > 0 && !isExcluded(normalized)) {
        names.add(normalized);
      }
    }
  }
  return names;
}

export const DEFAULT_AGY_CLI_COMMAND_NAMES = buildAgyCliCommandNames(DEFAULT_AGY_CLI_COMMANDS);

const AgyHelpResponse = Schema.Struct({
  status: Schema.optional(Schema.NullOr(Schema.String)),
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              commands: Schema.optional(
                Schema.NullOr(
                  Schema.Array(
                    Schema.Struct({
                      name: Schema.String,
                      aliases: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
                      description: Schema.optional(Schema.NullOr(Schema.String)),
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
const decodeAgyHelpResponse = Schema.decodeUnknownOption(Schema.fromJsonString(AgyHelpResponse));

/** Parses `agy -p /help --output-format json`. */
export function parseAgyHelpCommands(output: string): ReadonlyArray<AgyCliCommand> | undefined {
  const parsed = Option.getOrUndefined(decodeAgyHelpResponse(output.trim()));
  if (
    parsed === undefined ||
    (parsed.status !== undefined && parsed.status !== null && parsed.status !== "SUCCESS")
  ) {
    return undefined;
  }
  const raw = parsed.command?.data?.commands;
  if (raw === undefined) return undefined;
  const commands: Array<AgyCliCommand> = [];
  const seen = new Set<string>();
  for (const entry of raw ?? []) {
    const name = entry.name.trim().toLowerCase();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    const aliases = (entry.aliases ?? [])
      .map((alias) => alias.trim().toLowerCase())
      .filter((alias) => alias.length > 0 && alias !== name);
    const description = entry.description?.trim();
    commands.push({
      name,
      aliases,
      ...(description ? { description } : {}),
    });
  }
  return commands;
}

/** Merges prompt-level commands with discovered CLI-answered commands, excluding T3-owned ones. */
export function buildAgySlashCommands(
  cliCommands?: ReadonlyArray<AgyCliCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const result: Array<ServerProviderSlashCommand> = [];
  const seen = new Set<string>();
  for (const command of AGY_PROMPT_SLASH_COMMANDS) {
    seen.add(command.name.toLowerCase());
    result.push(command);
  }
  for (const command of cliCommands ?? []) {
    const name = command.name.trim().toLowerCase();
    if (name.length === 0 || T3_OWNED_SLASH_COMMANDS.has(name) || seen.has(name)) continue;
    seen.add(name);
    result.push({
      name,
      ...(command.description ? { description: command.description } : {}),
    });
  }
  return result;
}

const SLASH_COMMAND_HEAD_PATTERN = /^\/([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?:\s|$)/;

/** Returns the CLI-answered slash command if the user message opens with one. */
export function matchAgyCliCommand(
  prompt: string,
  cliCommandNames: ReadonlySet<string>,
  inlineContextLength = 0,
): { readonly name: string; readonly commandText: string } | undefined {
  const userText = (inlineContextLength > 0 ? prompt.slice(inlineContextLength) : prompt).trim();
  const match = SLASH_COMMAND_HEAD_PATTERN.exec(userText);
  if (!match) return undefined;
  const name = (match[1] ?? "").toLowerCase();
  if (!cliCommandNames.has(name)) return undefined;
  return { name, commandText: userText };
}

export function agyPrintCommandArgs(
  commandText: string,
  options: {
    readonly outputFormat: "text" | "json";
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
  },
): Array<string> {
  return [
    "--print",
    commandText,
    "--output-format",
    options.outputFormat,
    ...(options.model === undefined ? [] : ["--model", options.model]),
    ...(options.effort === undefined ? [] : ["--effort", options.effort]),
  ];
}

const AgyUsageBucket = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(Schema.String)),
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
});

const AgyUsageGroup = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  buckets: Schema.optional(Schema.NullOr(Schema.Array(AgyUsageBucket))),
});
export type AgyUsageGroup = typeof AgyUsageGroup.Type;

const AgyUsageResponse = Schema.Struct({
  status: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  command: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optional(Schema.NullOr(Schema.String)),
        data: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              groups: Schema.optional(Schema.NullOr(Schema.Array(AgyUsageGroup))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const decodeAgyUsageResponse = Schema.decodeUnknownOption(Schema.fromJsonString(AgyUsageResponse));

const DURATION_UNIT_MINUTES: Record<string, number> = {
  w: 7 * 24 * 60,
  d: 24 * 60,
  h: 60,
  m: 1,
};

export function parseAgyWindowDurationMins(window: string | null | undefined): number | undefined {
  const trimmed = window?.trim();
  if (!trimmed || !/^(?:\d+\s*[wdhm]\s*)+$/i.test(trimmed)) return undefined;
  let total = 0;
  for (const match of trimmed.matchAll(/(\d+)\s*([wdhm])/gi)) {
    const amount = Number(match[1]);
    const multiplier = DURATION_UNIT_MINUTES[(match[2] ?? "").toLowerCase()];
    if (!Number.isSafeInteger(amount) || multiplier === undefined) return undefined;
    total += amount * multiplier;
  }
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

function resolveGroupModelIds(
  description: string | null | undefined,
  exactMap: ReadonlyMap<string, string>,
  lowerMap: ReadonlyMap<string, string>,
): ReadonlyArray<string> | undefined {
  const trimmed = description?.trim();
  if (!trimmed) return undefined;
  const match = /^Models within this group:\s*(.+)$/i.exec(trimmed);
  if (!match?.[1] || exactMap.size === 0) return [];
  const slugs = new Set<string>();
  for (const part of match[1].split(",")) {
    const name = part.trim();
    if (name.length === 0) continue;
    const slug = exactMap.get(name) ?? lowerMap.get(name.toLowerCase());
    if (slug) slugs.add(slug);
  }
  return [...slugs];
}

function uniqueWindowId(baseId: string, seenIds: Set<string>): string {
  if (!seenIds.has(baseId)) {
    seenIds.add(baseId);
    return baseId;
  }
  let suffix = 2;
  while (seenIds.has(`${baseId}-${suffix}`)) {
    suffix += 1;
  }
  const unique = `${baseId}-${suffix}`;
  seenIds.add(unique);
  return unique;
}

function usageWindowKind(durationMins: number | undefined): ServerProviderUsageWindow["kind"] {
  if (durationMins === undefined) return "other";
  if (durationMins <= 24 * 60) return "session";
  if (durationMins <= 7 * 24 * 60) return "weekly";
  if (durationMins <= 31 * 24 * 60) return "monthly";
  return "other";
}

function parseIsoTimestamp(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const parsed = DateTime.make(trimmed);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

export interface ParsedAgyUsageResponse {
  readonly status: string | undefined;
  readonly error: string | undefined;
  readonly groups: ReadonlyArray<AgyUsageGroup>;
  readonly limits: ServerProviderUsageLimits;
}

/** Parses `agy usage --json` and `agy -p /usage --output-format json`. */
export function parseAgyUsageResponse(
  output: string,
  checkedAt: string,
  options?: { readonly modelNameToSlug?: ReadonlyMap<string, string> },
): ParsedAgyUsageResponse | undefined {
  const parsed = Option.getOrUndefined(decodeAgyUsageResponse(output.trim()));
  if (parsed === undefined) return undefined;
  if (parsed.status !== undefined && parsed.status !== null && parsed.status !== "SUCCESS") {
    return {
      status: parsed.status,
      error: parsed.error?.trim() || undefined,
      groups: [],
      limits: makeUsageLimits({ checkedAt, windows: [] }),
    };
  }
  if (
    parsed.command?.name !== undefined &&
    parsed.command.name !== null &&
    parsed.command.name !== "usage"
  ) {
    return undefined;
  }
  const groups = parsed.command?.data?.groups;
  if (groups === undefined) return undefined;
  const nonNullGroups = groups ?? [];
  const exactModelMap = options?.modelNameToSlug;
  const lowerModelMap = new Map<string, string>();
  if (exactModelMap !== undefined) {
    for (const [name, slug] of exactModelMap) {
      const lowered = name.toLowerCase();
      if (!lowerModelMap.has(lowered)) lowerModelMap.set(lowered, slug);
    }
  }
  const windows: Array<ServerProviderUsageWindow> = [];
  const seenIds = new Set<string>();
  for (const group of nonNullGroups) {
    const groupName = group.name.trim();
    if (groupName.length === 0) continue;
    const buckets = group.buckets ?? [];
    const modelIds =
      exactModelMap === undefined
        ? undefined
        : resolveGroupModelIds(group.description, exactModelMap, lowerModelMap);
    for (const [index, bucket] of buckets.entries()) {
      if (
        typeof bucket.remaining_fraction !== "number" ||
        !Number.isFinite(bucket.remaining_fraction)
      ) {
        continue;
      }
      const rawId =
        bucket.id?.trim() ||
        `${groupName}:${bucket.name?.trim() || bucket.window?.trim() || index}`;
      const id = uniqueWindowId(rawId, seenIds);
      const windowDurationMins = parseAgyWindowDurationMins(bucket.window);
      const suffix = bucket.window?.trim() || bucket.name?.trim();
      const label = buckets.length > 1 && suffix ? `${groupName} (${suffix})` : groupName;
      const resetsAt = parseIsoTimestamp(bucket.reset_time);
      windows.push({
        id,
        kind: usageWindowKind(windowDurationMins),
        label,
        usedPercent: clampPercent(Math.round((1 - bucket.remaining_fraction) * 100)),
        ...(modelIds === undefined ? {} : { modelIds }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      });
    }
  }
  return {
    status: parsed.status ?? undefined,
    error: undefined,
    groups: nonNullGroups,
    limits: makeUsageLimits({ checkedAt, windows }),
  };
}

function escapeMarkdownTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

/** Formats parsed `agy usage --json` groups as a readable Markdown table. */
export function formatAgyUsageMarkdown(groups: ReadonlyArray<AgyUsageGroup>): string {
  const rows: Array<string> = [];
  for (const group of groups) {
    const groupName = group.name.trim();
    if (groupName.length === 0) continue;
    for (const bucket of group.buckets ?? []) {
      const limit = bucket.name?.trim() || bucket.window?.trim() || "Quota";
      const remaining =
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
          ? `${clampPercent(Math.round(bucket.remaining_fraction * 100))}%`
          : "-";
      const resets = bucket.reset_time?.trim() || "-";
      rows.push(
        `| ${escapeMarkdownTableCell(groupName)} | ${escapeMarkdownTableCell(limit)} | ${remaining} | ${escapeMarkdownTableCell(resets)} |`,
      );
    }
  }
  if (rows.length === 0) return "No quota usage reported.";
  return ["| Group | Limit | Remaining | Resets |", "| --- | --- | --- | --- |", ...rows].join(
    "\n",
  );
}
