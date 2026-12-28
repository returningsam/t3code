import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { PrOutcomeReport } from "@t3tools/contracts/prOutcomes";
import { ProviderDriverKind, isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  formatModelSlugName,
  resolveSelectableModel,
  type SelectableModelOption,
} from "@t3tools/shared/model";
import { getLocale, mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { ShareSegment } from "./UsageShareBar";
import { PROVIDER_PRESENTATION, usageProviderKind } from "./usageProviders";

const MIN_IMPLEMENTER_PRS = 3;
const MIN_REVIEWER_RUNS = 3;
const MIN_PRECISION_JUDGED = 10;

const UNKNOWN_KEY = "unknown";
const UNKNOWN_BAR_COLOR = "color-mix(in oklab, var(--muted-foreground) 45%, transparent)";
// Keep in sync with apps/server/src/prOutcomes/prOutcomeReport.ts.
const TRAILING_EFFORT_PATTERN = /^(.+?)-(extra-low|low|medium|high|xhigh|max)$/i;
const SNAKE_CASE_PATTERN = /^[a-z0-9]+(?:_[a-z0-9]+)+$/i;
const KEBAB_OR_SNAKE_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i;

const NOT_RECORDED = msg("Not recorded");

const KNOWN_DRIVERS: readonly ProviderDriverKind[] = Object.keys(PROVIDER_DISPLAY_NAMES)
  .filter(isProviderDriverKind)
  .toSorted((left, right) => right.length - left.length);

const DRIVER_BY_LOWER_KEY = new Map<string, ProviderDriverKind>();
const DRIVER_BY_LOWER_LABEL = new Map<string, ProviderDriverKind>();
for (const driver of KNOWN_DRIVERS) {
  DRIVER_BY_LOWER_KEY.set(driver.toLowerCase(), driver);
  const label = lookupOwn(PROVIDER_DISPLAY_NAMES, driver);
  if (label) DRIVER_BY_LOWER_LABEL.set(label.toLowerCase(), driver);
}
for (const definition of providerClients.definitions) {
  const driver = definition.driverKind;
  if (!DRIVER_BY_LOWER_KEY.has(driver.toLowerCase())) {
    DRIVER_BY_LOWER_KEY.set(driver.toLowerCase(), driver);
  }
  if (definition.label && !DRIVER_BY_LOWER_LABEL.has(definition.label.toLowerCase())) {
    DRIVER_BY_LOWER_LABEL.set(definition.label.toLowerCase(), driver);
  }
}

const FAMILY_BRAND_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  gemini: "Gemini",
  openai: "OpenAI",
};

const FAMILY_LOCALIZED_LABELS: Readonly<Record<string, string | Msg>> = {
  local: msg({ context: "model family" })`Local`,
  other: msg({ context: "model family" })`Other`,
};

const FAMILY_DRIVERS: Readonly<Record<string, readonly ProviderDriverKind[]>> = {
  gemini: [ProviderDriverKind.make("antigravityCli"), ProviderDriverKind.make("antigravity")],
  anthropic: [ProviderDriverKind.make("claudeAgent"), ProviderDriverKind.make("antigravityCli")],
  openai: [ProviderDriverKind.make("codex")],
  local: [ProviderDriverKind.make("pi")],
};

const EFFORT_LABELS: Readonly<Record<string, string | Msg>> = {
  "extra-low": msg({ context: "effort level" })`Extra low`,
  low: msg({ context: "effort level" })`Low`,
  medium: msg({ context: "effort level" })`Medium`,
  high: msg({ context: "effort level" })`High`,
  xhigh: msg({ context: "effort level" })`Extra high`,
  max: msg({ context: "effort level" })`Max`,
  ultrathink: msg({ context: "effort level" })`Ultrathink`,
  default: msg({ context: "effort level" })`Default`,
  auto: msg({ context: "effort level" })`Auto`,
  none: msg({ context: "effort level" })`None`,
};

const ROUTING_REASON_LABELS: Readonly<Record<string, string | Msg>> = {
  default: msg({ context: "routing reason" })`Default`,
  headroom_gap: msg("Headroom gap"),
  short_window_tie: msg("Short window tie-breaker"),
  hard_floor: msg("Quota floor"),
  pool_fallback: msg("Pool fallback"),
  no_usage_data: msg("No usage data"),
  user_override: msg("User override"),
  user_preference: msg("User preference"),
};

const LENS_LABELS: Readonly<Record<string, string | Msg>> = {
  correctness: msg({ context: "code review lens" })`Correctness`,
  regressions: msg({ context: "code review lens" })`Regressions`,
  conventions: msg({ context: "code review lens" })`Conventions`,
  risk: msg({ context: "code review lens" })`Risk`,
  subsystem: msg({ context: "code review lens" })`Subsystem`,
};

const HARNESS_FALLBACK_LABELS: Readonly<Record<string, string | Msg>> = {
  single_family: msg("Single family"),
  self_fallback: msg("Self fallback"),
  pi_local_stopped: msg("Local model stopped"),
  pi_local_timeout: msg("Local model timed out"),
  user_override: msg("User override"),
  user_provider_rule: msg("User provider rule"),
  antigravity_quota_to_claude: msg("Antigravity quota fallback to Claude"),
};

export type PrOutcomeProviderInfo = Pick<
  ServerProvider,
  "instanceId" | "driver" | "displayName" | "accentColor" | "iconUrl"
> & {
  readonly models: ReadonlyArray<SelectableModelOption>;
};

export interface ResolvedProvider {
  readonly isUnknown: boolean;
  readonly driverKind: ProviderDriverKind | null;
  readonly driverKey: string;
  readonly driverLabel: string;
  readonly instanceLabel: string;
  readonly accentColor: string | undefined;
  readonly iconUrl: string | undefined;
  readonly color: string;
  readonly matched: PrOutcomeProviderInfo | null;
}

export interface ResolvedModel {
  readonly isUnknown: boolean;
  readonly key: string;
  readonly label: string;
}

interface ModelOutcomeCounts {
  prs: number;
  merged: number;
  stopped: number;
  dropped: number;
  rateLimited: number;
  fixRoundsSum: number;
}

interface ModelOutcomeMetrics {
  readonly prs: number;
  readonly merged: number;
  readonly stopped: number;
  readonly dropped: number;
  readonly rateLimited: number;
  readonly avgFixRounds: number;
  readonly mergeRate: number;
  readonly isLowSample: boolean;
}

export interface ModelEffortRow extends ModelOutcomeMetrics {
  readonly key: string;
  readonly effortLabel: string;
  readonly effortIsUnknown: boolean;
}

export interface ModelOutcomeRow extends ModelOutcomeMetrics {
  readonly key: string;
  readonly isUnknown: boolean;
  readonly driverKind: ProviderDriverKind | null;
  readonly driverLabel: string;
  readonly providerIsUnknown: boolean;
  readonly instanceLabels: readonly string[];
  readonly iconUrl: string | undefined;
  readonly color: string;
  readonly modelLabel: string;
  readonly modelIsUnknown: boolean;
  readonly efforts: readonly ModelEffortRow[];
}

export interface ReviewEffortSummary {
  readonly key: string;
  readonly label: string;
  readonly isUnknown: boolean;
  readonly runs: number;
}

export interface ReviewBreakdownRow {
  readonly key: string;
  readonly effortLabel: string;
  readonly effortIsUnknown: boolean;
  readonly lensLabel: string;
  readonly lensIsUnknown: boolean;
  readonly runs: number;
  readonly proposed: number;
  readonly blocking: number;
  readonly worthFixing: number;
  readonly rejected: number;
  readonly uniqueConfirmed: number;
  readonly confirmed: number;
  readonly judged: number;
  readonly precision: number | null;
  readonly isLowSample: boolean;
}

export interface ReviewModelRow {
  readonly key: string;
  readonly isUnknown: boolean;
  readonly familyLabel: string;
  readonly familyIsUnknown: boolean;
  readonly modelLabel: string;
  readonly modelIsUnknown: boolean;
  readonly runs: number;
  readonly proposed: number;
  readonly blocking: number;
  readonly worthFixing: number;
  readonly rejected: number;
  readonly uniqueConfirmed: number;
  readonly confirmed: number;
  readonly judged: number;
  readonly precision: number | null;
  readonly isLowSample: boolean;
  readonly efforts: readonly ReviewEffortSummary[];
  readonly breakdowns: readonly ReviewBreakdownRow[];
  readonly canExpand: boolean;
}

export interface ImplementerLeaderEntry {
  readonly key: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly driverLabel: string;
  readonly driverIsUnknown: boolean;
  readonly iconUrl: string | undefined;
  readonly modelLabel: string;
  readonly effortLabel: string;
  readonly effortIsUnknown: boolean;
  readonly qualifier: string | null;
  readonly prs: number;
  readonly merged: number;
  readonly mergeRate: number;
  readonly avgFixRounds: number;
}

export interface ReviewerLeaderEntry {
  readonly key: string;
  readonly familyLabel: string;
  readonly familyIsUnknown: boolean;
  readonly modelLabel: string;
  readonly effortLabel: string;
  readonly effortIsUnknown: boolean;
  readonly qualifier: string | null;
  readonly runs: number;
  readonly confirmed: number;
  readonly judged: number;
  readonly precision: number | null;
  readonly uniqueConfirmed: number;
}

export interface RoutingViewRow {
  readonly key: string;
  readonly isUnknown: boolean;
  readonly provider: ResolvedProvider;
  readonly reasonLabel: string;
  readonly reasonIsUnknown: boolean;
  readonly dispatches: number;
  readonly avgHeadroomLeft: number | null;
  readonly rateLimits: number;
}

export interface HarnessFallbackViewRow {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

export interface PrOutcomesView {
  readonly totals: {
    readonly prs: number;
    readonly merged: number;
    readonly mergeRate: number;
    readonly dispatches: number;
    readonly reviews: number;
  };
  readonly statusSegments: readonly ShareSegment[] | null;
  readonly leaders: {
    readonly highestMergeRate: readonly ImplementerLeaderEntry[];
    readonly fewestFixRounds: readonly ImplementerLeaderEntry[];
    readonly mostUsed: readonly ImplementerLeaderEntry[];
    readonly highestPrecision: readonly ReviewerLeaderEntry[];
    readonly mostUniqueCatches: readonly ReviewerLeaderEntry[];
  };
  readonly models: readonly ModelOutcomeRow[];
  readonly modelColumns: {
    readonly showStopped: boolean;
    readonly showDropped: boolean;
    readonly showRateLimited: boolean;
  };
  readonly reviews: readonly ReviewModelRow[];
  readonly reviewColumns: {
    readonly showBlocking: boolean;
    readonly showWorthFixing: boolean;
    readonly showRejected: boolean;
  };
  readonly routing: readonly RoutingViewRow[];
  readonly routingColumns: {
    readonly showRateLimits: boolean;
  };
  readonly harnessFallbacks: readonly HarnessFallbackViewRow[];
}

function isUnknownValue(value: string | null | undefined): boolean {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  return normalized === "" || normalized === UNKNOWN_KEY;
}

function lookupOwn<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function compareText(left: string, right: string, locale: string): number {
  return left.localeCompare(right, locale, { sensitivity: "base" });
}

function sentenceCase(text: string): string {
  const lower = text.toLowerCase();
  return lower.length === 0 ? "" : lower.charAt(0).toUpperCase() + lower.slice(1);
}

function driverDisplayName(driverKind: ProviderDriverKind, fallback: string): string {
  return (
    lookupOwn(PROVIDER_DISPLAY_NAMES, driverKind) ??
    providerClients.get(driverKind)?.label ??
    fallback
  );
}

function driverAccentColor(driverKind: ProviderDriverKind | null): string {
  if (driverKind === null) return UNKNOWN_BAR_COLOR;
  const kind = usageProviderKind(driverKind);
  const presentation = kind ? lookupOwn(PROVIDER_PRESENTATION, kind) : undefined;
  return presentation ? presentation.color : "var(--foreground)";
}

/** Strips a trailing effort suffix when effort is absent or matches, keeping `wt:` names intact. */
export function stripTrailingEffort(
  raw: string,
  explicitEffort?: string | null,
): {
  readonly slug: string;
  readonly suffixEffort: string | null;
} {
  const value = raw.trim();
  if (!value || value.startsWith("wt:")) return { slug: value, suffixEffort: null };
  const match = TRAILING_EFFORT_PATTERN.exec(value);
  const prefix = match?.[1]?.trim();
  const suffix = match?.[2]?.toLowerCase();
  if (!prefix || !suffix) return { slug: value, suffixEffort: null };
  const explicit = isUnknownValue(explicitEffort) ? null : explicitEffort!.trim().toLowerCase();
  if (explicit !== null && explicit !== suffix) return { slug: value, suffixEffort: null };
  return { slug: prefix, suffixEffort: suffix };
}

export function resolveProvider(
  raw: string | null | undefined,
  providers: readonly PrOutcomeProviderInfo[],
  resolve: MessageResolver = mSource,
): ResolvedProvider {
  if (isUnknownValue(raw)) {
    const label = resolve(NOT_RECORDED);
    return {
      isUnknown: true,
      driverKind: null,
      driverKey: UNKNOWN_KEY,
      driverLabel: label,
      instanceLabel: label,
      accentColor: undefined,
      iconUrl: undefined,
      color: UNKNOWN_BAR_COLOR,
      matched: null,
    };
  }
  const value = raw!.trim();
  const matched = providers.find((provider) => provider.instanceId === value) ?? null;
  if (matched !== null) {
    const instanceLabel = resolveProviderInstanceDisplayName(matched);
    const driverKind = matched.driver;
    const isAcpRegistry = driverKind === "acpRegistry";
    return {
      isUnknown: false,
      driverKind,
      driverKey: isAcpRegistry ? `acp:${value}` : driverKind,
      driverLabel: isAcpRegistry ? instanceLabel : driverDisplayName(driverKind, instanceLabel),
      instanceLabel,
      accentColor: matched.accentColor,
      iconUrl: matched.iconUrl,
      color: driverAccentColor(driverKind),
      matched,
    };
  }
  const lower = value.toLowerCase();
  const knownDriver = DRIVER_BY_LOWER_KEY.get(lower) ?? DRIVER_BY_LOWER_LABEL.get(lower);
  if (knownDriver !== undefined) {
    const label = driverDisplayName(knownDriver, value);
    return {
      isUnknown: false,
      driverKind: knownDriver,
      driverKey: knownDriver === "acpRegistry" ? `acp:${value}` : knownDriver,
      driverLabel: label,
      instanceLabel: label,
      accentColor: undefined,
      iconUrl: undefined,
      color: driverAccentColor(knownDriver),
      matched: null,
    };
  }
  for (const driver of KNOWN_DRIVERS) {
    if (lower.startsWith(`${driver.toLowerCase()}_`)) {
      const isAcpRegistry = driver === "acpRegistry";
      return {
        isUnknown: false,
        driverKind: driver,
        driverKey: isAcpRegistry ? `acp:${value}` : driver,
        driverLabel: isAcpRegistry ? value : driverDisplayName(driver, driver),
        instanceLabel: value,
        accentColor: undefined,
        iconUrl: undefined,
        color: driverAccentColor(driver),
        matched: null,
      };
    }
  }
  return {
    isUnknown: false,
    driverKind: null,
    driverKey: `raw:${lower}`,
    driverLabel: value,
    instanceLabel: value,
    accentColor: undefined,
    iconUrl: undefined,
    color: "var(--foreground)",
    matched: null,
  };
}

function normalizeFamilyKey(raw: string | null | undefined): string {
  if (isUnknownValue(raw)) return UNKNOWN_KEY;
  const lower = raw!.trim().toLowerCase();
  return lower === "claude" ? "anthropic" : lower;
}

function formatFamilyLabel(
  raw: string | null | undefined,
  resolve: MessageResolver = mSource,
): string {
  const key = normalizeFamilyKey(raw);
  if (key === UNKNOWN_KEY) return resolve(NOT_RECORDED);
  const brand = lookupOwn(FAMILY_BRAND_LABELS, key);
  if (brand !== undefined) return brand;
  const localized = lookupOwn(FAMILY_LOCALIZED_LABELS, key);
  if (localized !== undefined) return resolve(localized);
  return raw!.trim();
}

function formatEffortLabel(
  raw: string | null | undefined,
  resolve: MessageResolver = mSource,
): string {
  if (isUnknownValue(raw)) return resolve(NOT_RECORDED);
  const value = raw!.trim();
  const known = lookupOwn(EFFORT_LABELS, value.toLowerCase());
  return known === undefined ? value : resolve(known);
}

export function formatRoutingReason(
  raw: string | null | undefined,
  resolve: MessageResolver = mSource,
): string {
  if (isUnknownValue(raw)) return resolve(NOT_RECORDED);
  const value = raw!.trim();
  const known = lookupOwn(ROUTING_REASON_LABELS, value.toLowerCase());
  if (known !== undefined) return resolve(known);
  if (SNAKE_CASE_PATTERN.test(value)) return sentenceCase(value.replaceAll("_", " "));
  return value;
}

export function formatLensLabel(
  raw: string | null | undefined,
  resolve: MessageResolver = mSource,
): string {
  if (isUnknownValue(raw)) return resolve(NOT_RECORDED);
  const value = raw!.trim();
  const known = lookupOwn(LENS_LABELS, value.toLowerCase());
  if (known !== undefined) return resolve(known);
  const riskMatch = /^risk[-_](.+)$/i.exec(value);
  if (riskMatch?.[1]) {
    const topic = riskMatch[1].replace(/[-_]+/g, " ").toLowerCase();
    return resolve(msg({ context: "code review lens" })`Risk: ${{ topic }}`);
  }
  if (KEBAB_OR_SNAKE_PATTERN.test(value)) return sentenceCase(value.replace(/[-_]+/g, " "));
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function formatHarnessFallback(
  raw: string | null | undefined,
  resolve: MessageResolver = mSource,
): string {
  if (isUnknownValue(raw)) return resolve(NOT_RECORDED);
  const value = raw!.trim();
  const known = lookupOwn(HARNESS_FALLBACK_LABELS, value.toLowerCase());
  if (known !== undefined) return resolve(known);
  if (SNAKE_CASE_PATTERN.test(value)) return sentenceCase(value.replaceAll("_", " "));
  return value;
}

function matchCatalogModel(
  candidate: PrOutcomeProviderInfo,
  slug: string,
  slugLower: string,
): SelectableModelOption | undefined {
  const resolvedSlug = resolveSelectableModel(candidate.driver, slug, candidate.models);
  if (resolvedSlug !== null) {
    const model = candidate.models.find((option) => option.slug === resolvedSlug);
    if (model !== undefined) return model;
  }
  return candidate.models.find(
    (option) => option.name.toLowerCase().replace(/\s+/g, "-") === slugLower,
  );
}

function findUniqueModelName(
  candidates: readonly PrOutcomeProviderInfo[],
  slug: string,
  slugLower: string,
): { readonly kind: "match"; readonly name: string } | { readonly kind: "none" | "conflict" } {
  let matchedName: string | null = null;
  for (const candidate of candidates) {
    const model = matchCatalogModel(candidate, slug, slugLower);
    if (model === undefined) continue;
    if (matchedName !== null && matchedName.toLowerCase() !== model.name.toLowerCase()) {
      return { kind: "conflict" };
    }
    matchedName = model.name;
  }
  return matchedName === null ? { kind: "none" } : { kind: "match", name: matchedName };
}

export function resolveModel(
  raw: string | null | undefined,
  options: {
    readonly providers: readonly PrOutcomeProviderInfo[];
    readonly matchedProvider?: PrOutcomeProviderInfo | null;
    readonly driverKind?: ProviderDriverKind | null;
    readonly family?: string | null;
    readonly effort?: string | null | undefined;
    readonly resolve?: MessageResolver;
  },
): ResolvedModel & { readonly suffixEffort: string | null } {
  const resolve = options.resolve ?? mSource;
  if (isUnknownValue(raw)) {
    return { isUnknown: true, key: UNKNOWN_KEY, label: resolve(NOT_RECORDED), suffixEffort: null };
  }
  const { slug, suffixEffort } = stripTrailingEffort(raw!, options.effort);
  if (isUnknownValue(slug)) {
    return { isUnknown: true, key: UNKNOWN_KEY, label: resolve(NOT_RECORDED), suffixEffort };
  }
  const slugLower = slug.toLowerCase();

  const seen = new Set<string>();
  const collect = (list: readonly (PrOutcomeProviderInfo | null | undefined)[]) => {
    const group: PrOutcomeProviderInfo[] = [];
    for (const provider of list) {
      if (!provider || seen.has(provider.instanceId)) continue;
      seen.add(provider.instanceId);
      group.push(provider);
    }
    return group;
  };

  const directCandidates = collect([
    options.matchedProvider,
    ...(options.driverKind
      ? options.providers.filter((provider) => provider.driver === options.driverKind)
      : []),
  ]);
  for (const candidate of directCandidates) {
    const model = matchCatalogModel(candidate, slug, slugLower);
    if (model !== undefined) {
      return { isUnknown: false, key: model.name.toLowerCase(), label: model.name, suffixEffort };
    }
  }

  // `default` is provider-scoped across multiple drivers; never guess it via family or another driver.
  if (slugLower !== "default") {
    const familyKey = options.family ? normalizeFamilyKey(options.family) : UNKNOWN_KEY;
    const familyDrivers =
      familyKey === UNKNOWN_KEY || familyKey === "other"
        ? []
        : (lookupOwn(FAMILY_DRIVERS, familyKey) ?? []);
    const familyCandidates = collect(
      familyDrivers.flatMap((driver) =>
        options.providers.filter((provider) => provider.driver === driver),
      ),
    );
    const remainingCandidates = collect(options.providers);

    if (slugLower === "auto") {
      // `auto` resolves only when matching providers agree on one display name; a conflict stops fallback.
      const familyResult = findUniqueModelName(familyCandidates, slug, slugLower);
      const uniqueResult =
        familyResult.kind === "none"
          ? findUniqueModelName(remainingCandidates, slug, slugLower)
          : familyResult;
      if (uniqueResult.kind === "match") {
        return {
          isUnknown: false,
          key: uniqueResult.name.toLowerCase(),
          label: uniqueResult.name,
          suffixEffort,
        };
      }
    } else {
      for (const candidate of [...familyCandidates, ...remainingCandidates]) {
        const model = matchCatalogModel(candidate, slug, slugLower);
        if (model !== undefined) {
          return {
            isUnknown: false,
            key: model.name.toLowerCase(),
            label: model.name,
            suffixEffort,
          };
        }
      }
    }
  }

  const formatted = formatModelSlugName(slug);
  return { isUnknown: false, key: formatted.toLowerCase(), label: formatted, suffixEffort };
}

function withQualifiers<
  Entry extends {
    readonly modelLabel: string;
    readonly effortLabel: string;
    readonly effortIsUnknown: boolean;
  },
>(
  entries: readonly Entry[],
  qualifierOf: (entry: Entry) => string | null,
): Array<Entry & { readonly qualifier: string | null }> {
  const counts = new Map<string, number>();
  const keyOf = (entry: Entry) =>
    `${entry.modelLabel}\0${entry.effortIsUnknown ? "" : entry.effortLabel}`;
  for (const entry of entries) {
    const key = keyOf(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return entries.map((entry) => ({
    ...entry,
    qualifier: (counts.get(keyOf(entry)) ?? 0) > 1 ? qualifierOf(entry) : null,
  }));
}

interface EffortAccumulator extends ModelOutcomeCounts {
  readonly key: string;
  readonly effortLabel: string;
  readonly effortIsUnknown: boolean;
}

interface ModelAccumulator extends ModelOutcomeCounts {
  readonly key: string;
  readonly isUnknown: boolean;
  readonly driverKind: ProviderDriverKind | null;
  readonly driverLabel: string;
  readonly providerIsUnknown: boolean;
  readonly instanceLabels: Set<string>;
  iconUrl: string | undefined;
  readonly color: string;
  readonly modelLabel: string;
  readonly modelIsUnknown: boolean;
  readonly efforts: Map<string, EffortAccumulator>;
}

function outcomeMetricsFields(counts: ModelOutcomeCounts): ModelOutcomeMetrics {
  return {
    prs: counts.prs,
    merged: counts.merged,
    stopped: counts.stopped,
    dropped: counts.dropped,
    rateLimited: counts.rateLimited,
    avgFixRounds: counts.prs > 0 ? counts.fixRoundsSum / counts.prs : 0,
    mergeRate: counts.prs > 0 ? counts.merged / counts.prs : 0,
    isLowSample: counts.prs > 0 && counts.prs < MIN_IMPLEMENTER_PRS,
  };
}

interface ReviewCountsAccumulator {
  runs: number;
  proposed: number;
  blocking: number;
  worthFixing: number;
  rejected: number;
  uniqueConfirmed: number;
}

interface ReviewBreakdownAccumulator extends ReviewCountsAccumulator {
  readonly key: string;
  readonly effortLabel: string;
  readonly effortIsUnknown: boolean;
  readonly lensLabel: string;
  readonly lensIsUnknown: boolean;
}

interface FamilyVote {
  readonly key: string;
  readonly label: string;
  runs: number;
}

interface ReviewModelAccumulator extends ReviewCountsAccumulator {
  readonly key: string;
  readonly modelLabel: string;
  readonly modelIsUnknown: boolean;
  readonly familyVotes: Map<string, FamilyVote>;
  readonly efforts: Map<string, { key: string; label: string; isUnknown: boolean; runs: number }>;
  readonly breakdowns: Map<string, ReviewBreakdownAccumulator>;
}

function pickPrimaryFamily(
  votes: ReadonlyMap<string, FamilyVote>,
  resolve: MessageResolver,
  locale: string,
): { readonly key: string; readonly label: string; readonly isUnknown: boolean } {
  const rank = (vote: FamilyVote) => (vote.key === UNKNOWN_KEY ? 2 : vote.key === "other" ? 1 : 0);
  const sorted = [...votes.values()].toSorted(
    (left, right) =>
      rank(left) - rank(right) ||
      right.runs - left.runs ||
      compareText(left.label, right.label, locale),
  );
  const winner = sorted[0];
  if (winner === undefined || winner.key === UNKNOWN_KEY) {
    return { key: UNKNOWN_KEY, label: resolve(NOT_RECORDED), isUnknown: true };
  }
  return { key: winner.key, label: winner.label, isUnknown: false };
}

function precisionFields(blocking: number, worthFixing: number, rejected: number) {
  const confirmed = blocking + worthFixing;
  const judged = confirmed + rejected;
  return {
    confirmed,
    judged,
    precision: judged > 0 ? confirmed / judged : null,
    isLowSample: judged > 0 && judged < MIN_PRECISION_JUDGED,
  };
}

export function buildPrOutcomesView(
  report: PrOutcomeReport,
  providers: readonly PrOutcomeProviderInfo[],
  resolve: MessageResolver = mSource,
  locale: string = getLocale(),
): PrOutcomesView {
  const cmp = (left: string, right: string) => compareText(left, right, locale);
  let totalPrs = 0;
  let totalMerged = 0;

  const modelBuckets = new Map<string, ModelAccumulator>();
  const implementerBuckets = new Map<
    string,
    {
      readonly key: string;
      readonly driverKind: ProviderDriverKind | null;
      readonly driverLabel: string;
      readonly driverIsUnknown: boolean;
      iconUrl: string | undefined;
      readonly modelLabel: string;
      readonly effortLabel: string;
      readonly effortIsUnknown: boolean;
      prs: number;
      merged: number;
      fixRoundsSum: number;
    }
  >();

  for (const row of report.prQuality) {
    totalPrs += row.prs;
    totalMerged += row.merged;

    const provider = resolveProvider(row.provider, providers, resolve);
    const model = resolveModel(row.model, {
      providers,
      matchedProvider: provider.matched,
      driverKind: provider.driverKind,
      effort: row.effort,
      resolve,
    });
    const rawEffort = !isUnknownValue(row.effort) ? row.effort : (model.suffixEffort ?? row.effort);
    const effortIsUnknown = isUnknownValue(rawEffort);
    const effortKey = effortIsUnknown ? UNKNOWN_KEY : rawEffort.trim().toLowerCase();
    const effortLabel = formatEffortLabel(rawEffort, resolve);

    const modelKey = `${provider.driverKey}\0${model.key}`;
    let bucket = modelBuckets.get(modelKey);
    if (bucket === undefined) {
      bucket = {
        key: modelKey,
        isUnknown: model.isUnknown && provider.isUnknown,
        driverKind: provider.driverKind,
        driverLabel: provider.driverLabel,
        providerIsUnknown: provider.isUnknown,
        instanceLabels: new Set(),
        iconUrl: provider.iconUrl,
        color: provider.color,
        modelLabel: model.label,
        modelIsUnknown: model.isUnknown,
        prs: 0,
        merged: 0,
        stopped: 0,
        dropped: 0,
        rateLimited: 0,
        fixRoundsSum: 0,
        efforts: new Map(),
      };
      modelBuckets.set(modelKey, bucket);
    }
    if (bucket.iconUrl === undefined && provider.iconUrl !== undefined) {
      bucket.iconUrl = provider.iconUrl;
    }
    if (!provider.isUnknown) bucket.instanceLabels.add(provider.instanceLabel);
    // Server rounds avgFixRounds to 2 decimals; for prs < 100 the error is < 0.5 so rounding recovers the exact integer sum.
    const rowFixSum =
      row.prs < 100 ? Math.round(row.avgFixRounds * row.prs) : row.avgFixRounds * row.prs;
    bucket.prs += row.prs;
    bucket.merged += row.merged;
    bucket.stopped += row.stopped;
    bucket.dropped += row.dropped;
    bucket.rateLimited += row.rateLimited;
    bucket.fixRoundsSum += rowFixSum;

    let effortBucket = bucket.efforts.get(effortKey);
    if (effortBucket === undefined) {
      effortBucket = {
        key: effortKey,
        effortLabel,
        effortIsUnknown,
        prs: 0,
        merged: 0,
        stopped: 0,
        dropped: 0,
        rateLimited: 0,
        fixRoundsSum: 0,
      };
      bucket.efforts.set(effortKey, effortBucket);
    }
    effortBucket.prs += row.prs;
    effortBucket.merged += row.merged;
    effortBucket.stopped += row.stopped;
    effortBucket.dropped += row.dropped;
    effortBucket.rateLimited += row.rateLimited;
    effortBucket.fixRoundsSum += rowFixSum;

    if (!model.isUnknown) {
      const leaderKey = `${provider.driverKey}\0${model.key}\0${effortKey}`;
      let leader = implementerBuckets.get(leaderKey);
      if (leader === undefined) {
        leader = {
          key: leaderKey,
          driverKind: provider.driverKind,
          driverLabel: provider.driverLabel,
          driverIsUnknown: provider.isUnknown,
          iconUrl: provider.iconUrl,
          modelLabel: model.label,
          effortLabel,
          effortIsUnknown,
          prs: 0,
          merged: 0,
          fixRoundsSum: 0,
        };
        implementerBuckets.set(leaderKey, leader);
      }
      if (leader.iconUrl === undefined && provider.iconUrl !== undefined) {
        leader.iconUrl = provider.iconUrl;
      }
      leader.prs += row.prs;
      leader.merged += row.merged;
      leader.fixRoundsSum += rowFixSum;
    }
  }

  const models: ModelOutcomeRow[] = [...modelBuckets.values()]
    .map((bucket) => ({
      key: bucket.key,
      isUnknown: bucket.isUnknown,
      driverKind: bucket.driverKind,
      driverLabel: bucket.driverLabel,
      providerIsUnknown: bucket.providerIsUnknown,
      instanceLabels: [...bucket.instanceLabels].toSorted(cmp),
      iconUrl: bucket.iconUrl,
      color: bucket.color,
      modelLabel: bucket.modelLabel,
      modelIsUnknown: bucket.modelIsUnknown,
      ...outcomeMetricsFields(bucket),
      efforts: [...bucket.efforts.values()]
        .map((effort) => ({
          key: effort.key,
          effortLabel: effort.effortLabel,
          effortIsUnknown: effort.effortIsUnknown,
          ...outcomeMetricsFields(effort),
        }))
        .toSorted(
          (left, right) =>
            Number(left.effortIsUnknown) - Number(right.effortIsUnknown) ||
            right.prs - left.prs ||
            right.merged - left.merged ||
            cmp(left.effortLabel, right.effortLabel),
        ),
    }))
    .toSorted(
      (left, right) =>
        Number(left.modelIsUnknown) - Number(right.modelIsUnknown) ||
        Number(left.isUnknown) - Number(right.isUnknown) ||
        right.prs - left.prs ||
        right.merged - left.merged ||
        cmp(left.modelLabel, right.modelLabel) ||
        cmp(left.driverLabel, right.driverLabel),
    );

  const reviewBuckets = new Map<string, ReviewModelAccumulator>();
  const reviewerLeaderBuckets = new Map<
    string,
    {
      readonly key: string;
      readonly modelLabel: string;
      readonly effortLabel: string;
      readonly effortIsUnknown: boolean;
      readonly familyVotes: Map<string, FamilyVote>;
      runs: number;
      blocking: number;
      worthFixing: number;
      rejected: number;
      uniqueConfirmed: number;
    }
  >();

  for (const row of report.reviews) {
    const familyKey = normalizeFamilyKey(row.family);
    const familyLabel = formatFamilyLabel(row.family, resolve);
    const model = resolveModel(row.model, {
      providers,
      family: familyKey,
      effort: row.effort,
      resolve,
    });
    const rawEffort = !isUnknownValue(row.effort) ? row.effort : (model.suffixEffort ?? row.effort);
    const effortIsUnknown = isUnknownValue(rawEffort);
    const effortKey = effortIsUnknown ? UNKNOWN_KEY : rawEffort!.trim().toLowerCase();
    const effortLabel = formatEffortLabel(rawEffort, resolve);
    const lensIsUnknown = isUnknownValue(row.lens);
    const lensKey = lensIsUnknown ? UNKNOWN_KEY : row.lens.trim().toLowerCase();
    const lensLabel = formatLensLabel(row.lens, resolve);

    const parentKey = model.isUnknown ? `${UNKNOWN_KEY}\0${familyKey}` : model.key;
    let parent = reviewBuckets.get(parentKey);
    if (parent === undefined) {
      parent = {
        key: parentKey,
        modelLabel: model.label,
        modelIsUnknown: model.isUnknown,
        familyVotes: new Map(),
        runs: 0,
        proposed: 0,
        blocking: 0,
        worthFixing: 0,
        rejected: 0,
        uniqueConfirmed: 0,
        efforts: new Map(),
        breakdowns: new Map(),
      };
      reviewBuckets.set(parentKey, parent);
    }
    const familyVote = parent.familyVotes.get(familyKey) ?? {
      key: familyKey,
      label: familyLabel,
      runs: 0,
    };
    familyVote.runs += row.runs;
    parent.familyVotes.set(familyKey, familyVote);

    parent.runs += row.runs;
    parent.proposed += row.proposed;
    parent.blocking += row.blocking;
    parent.worthFixing += row.worthFixing;
    parent.rejected += row.rejected;
    parent.uniqueConfirmed += row.uniqueConfirmed;

    const effortSummary = parent.efforts.get(effortKey) ?? {
      key: effortKey,
      label: effortLabel,
      isUnknown: effortIsUnknown,
      runs: 0,
    };
    effortSummary.runs += row.runs;
    parent.efforts.set(effortKey, effortSummary);

    const breakdownKey = `${effortKey}\0${lensKey}`;
    let breakdown = parent.breakdowns.get(breakdownKey);
    if (breakdown === undefined) {
      breakdown = {
        key: breakdownKey,
        effortLabel,
        effortIsUnknown,
        lensLabel,
        lensIsUnknown,
        runs: 0,
        proposed: 0,
        blocking: 0,
        worthFixing: 0,
        rejected: 0,
        uniqueConfirmed: 0,
      };
      parent.breakdowns.set(breakdownKey, breakdown);
    }
    breakdown.runs += row.runs;
    breakdown.proposed += row.proposed;
    breakdown.blocking += row.blocking;
    breakdown.worthFixing += row.worthFixing;
    breakdown.rejected += row.rejected;
    breakdown.uniqueConfirmed += row.uniqueConfirmed;

    if (!model.isUnknown) {
      const leaderKey = `${model.key}\0${effortKey}`;
      let leader = reviewerLeaderBuckets.get(leaderKey);
      if (leader === undefined) {
        leader = {
          key: leaderKey,
          modelLabel: model.label,
          effortLabel,
          effortIsUnknown,
          familyVotes: new Map(),
          runs: 0,
          blocking: 0,
          worthFixing: 0,
          rejected: 0,
          uniqueConfirmed: 0,
        };
        reviewerLeaderBuckets.set(leaderKey, leader);
      }
      const leaderFamilyVote = leader.familyVotes.get(familyKey) ?? {
        key: familyKey,
        label: familyLabel,
        runs: 0,
      };
      leaderFamilyVote.runs += row.runs;
      leader.familyVotes.set(familyKey, leaderFamilyVote);
      leader.runs += row.runs;
      leader.blocking += row.blocking;
      leader.worthFixing += row.worthFixing;
      leader.rejected += row.rejected;
      leader.uniqueConfirmed += row.uniqueConfirmed;
    }
  }

  const reviews: ReviewModelRow[] = [...reviewBuckets.values()]
    .map((parent) => {
      const family = pickPrimaryFamily(parent.familyVotes, resolve, locale);
      const breakdowns: ReviewBreakdownRow[] = [...parent.breakdowns.values()]
        .map((breakdown) => ({
          ...breakdown,
          ...precisionFields(breakdown.blocking, breakdown.worthFixing, breakdown.rejected),
        }))
        .toSorted(
          (left, right) =>
            Number(left.effortIsUnknown && left.lensIsUnknown) -
              Number(right.effortIsUnknown && right.lensIsUnknown) ||
            Number(left.effortIsUnknown) - Number(right.effortIsUnknown) ||
            Number(left.lensIsUnknown) - Number(right.lensIsUnknown) ||
            right.runs - left.runs ||
            right.proposed - left.proposed ||
            cmp(left.effortLabel, right.effortLabel) ||
            cmp(left.lensLabel, right.lensLabel),
        );
      return {
        key: parent.key,
        isUnknown: parent.modelIsUnknown && family.isUnknown,
        familyLabel: family.label,
        familyIsUnknown: family.isUnknown,
        modelLabel: parent.modelLabel,
        modelIsUnknown: parent.modelIsUnknown,
        runs: parent.runs,
        proposed: parent.proposed,
        blocking: parent.blocking,
        worthFixing: parent.worthFixing,
        rejected: parent.rejected,
        uniqueConfirmed: parent.uniqueConfirmed,
        ...precisionFields(parent.blocking, parent.worthFixing, parent.rejected),
        efforts: [...parent.efforts.values()].toSorted(
          (left, right) =>
            Number(left.isUnknown) - Number(right.isUnknown) ||
            right.runs - left.runs ||
            cmp(left.label, right.label),
        ),
        breakdowns,
        canExpand:
          breakdowns.length > 1 || (breakdowns.length === 1 && !breakdowns[0]!.lensIsUnknown),
      };
    })
    .toSorted(
      (left, right) =>
        Number(left.modelIsUnknown) - Number(right.modelIsUnknown) ||
        Number(left.isUnknown) - Number(right.isUnknown) ||
        right.runs - left.runs ||
        right.proposed - left.proposed ||
        cmp(left.modelLabel, right.modelLabel) ||
        cmp(left.familyLabel, right.familyLabel),
    );

  const qualifiedImplementers = [...implementerBuckets.values()]
    .filter((entry) => entry.prs >= MIN_IMPLEMENTER_PRS)
    .map((entry) => ({
      ...entry,
      mergeRate: entry.merged / entry.prs,
      avgFixRounds: entry.fixRoundsSum / entry.prs,
    }));

  const implementerQualifier = (entry: (typeof qualifiedImplementers)[number]) =>
    entry.driverIsUnknown ? null : entry.driverLabel;

  const highestMergeRate = withQualifiers(
    qualifiedImplementers
      .toSorted(
        (left, right) =>
          right.mergeRate - left.mergeRate ||
          right.merged - left.merged ||
          right.prs - left.prs ||
          left.avgFixRounds - right.avgFixRounds ||
          cmp(left.modelLabel, right.modelLabel) ||
          cmp(left.effortLabel, right.effortLabel) ||
          cmp(left.driverLabel, right.driverLabel),
      )
      .slice(0, 3),
    implementerQualifier,
  );

  const fewestFixRounds = withQualifiers(
    qualifiedImplementers
      .toSorted(
        (left, right) =>
          left.avgFixRounds - right.avgFixRounds ||
          right.prs - left.prs ||
          right.merged - left.merged ||
          cmp(left.modelLabel, right.modelLabel) ||
          cmp(left.effortLabel, right.effortLabel) ||
          cmp(left.driverLabel, right.driverLabel),
      )
      .slice(0, 3),
    implementerQualifier,
  );

  const mostUsed = withQualifiers(
    qualifiedImplementers
      .toSorted(
        (left, right) =>
          right.prs - left.prs ||
          right.merged - left.merged ||
          left.avgFixRounds - right.avgFixRounds ||
          cmp(left.modelLabel, right.modelLabel) ||
          cmp(left.effortLabel, right.effortLabel) ||
          cmp(left.driverLabel, right.driverLabel),
      )
      .slice(0, 3),
    implementerQualifier,
  );

  const qualifiedReviewers = [...reviewerLeaderBuckets.values()]
    .filter((entry) => entry.runs >= MIN_REVIEWER_RUNS)
    .map((entry) => {
      const family = pickPrimaryFamily(entry.familyVotes, resolve, locale);
      return {
        key: entry.key,
        familyLabel: family.label,
        familyIsUnknown: family.isUnknown,
        modelLabel: entry.modelLabel,
        effortLabel: entry.effortLabel,
        effortIsUnknown: entry.effortIsUnknown,
        runs: entry.runs,
        uniqueConfirmed: entry.uniqueConfirmed,
        ...precisionFields(entry.blocking, entry.worthFixing, entry.rejected),
      };
    });

  const reviewerQualifier = (entry: (typeof qualifiedReviewers)[number]) =>
    entry.familyIsUnknown ? null : entry.familyLabel;

  const highestPrecision = withQualifiers(
    qualifiedReviewers
      .filter((entry) => entry.judged >= MIN_PRECISION_JUDGED && entry.precision !== null)
      .toSorted(
        (left, right) =>
          (right.precision ?? 0) - (left.precision ?? 0) ||
          right.judged - left.judged ||
          right.runs - left.runs ||
          cmp(left.modelLabel, right.modelLabel) ||
          cmp(left.effortLabel, right.effortLabel) ||
          cmp(left.familyLabel, right.familyLabel),
      )
      .slice(0, 3),
    reviewerQualifier,
  );

  const mostUniqueCatches = withQualifiers(
    qualifiedReviewers
      .toSorted(
        (left, right) =>
          right.uniqueConfirmed - left.uniqueConfirmed ||
          right.runs - left.runs ||
          cmp(left.modelLabel, right.modelLabel) ||
          cmp(left.effortLabel, right.effortLabel) ||
          cmp(left.familyLabel, right.familyLabel),
      )
      .slice(0, 3),
    reviewerQualifier,
  );

  const rateLimits = new Map(report.rateLimitsByProvider.map(({ name, count }) => [name, count]));
  const routing: RoutingViewRow[] = report.routing
    .map((row) => {
      const provider = resolveProvider(row.provider, providers, resolve);
      const reasonIsUnknown = isUnknownValue(row.reason);
      return {
        key: `${row.provider}\0${row.reason}`,
        isUnknown: provider.isUnknown && reasonIsUnknown,
        provider,
        reasonLabel: formatRoutingReason(row.reason, resolve),
        reasonIsUnknown,
        dispatches: row.dispatches,
        avgHeadroomLeft: row.avgHeadroomLeft,
        rateLimits: rateLimits.get(row.provider) ?? 0,
      };
    })
    .toSorted(
      (left, right) =>
        Number(left.provider.isUnknown) - Number(right.provider.isUnknown) ||
        Number(left.isUnknown) - Number(right.isUnknown) ||
        right.dispatches - left.dispatches ||
        cmp(left.provider.instanceLabel, right.provider.instanceLabel) ||
        cmp(left.reasonLabel, right.reasonLabel),
    );

  const statusCounts = report.statusCounts;
  const kpiPrs =
    statusCounts === undefined
      ? totalPrs
      : statusCounts.merged + statusCounts.open + statusCounts.stopped + statusCounts.dropped;
  const kpiMerged = statusCounts === undefined ? totalMerged : statusCounts.merged;
  const statusSegments: readonly ShareSegment[] | null =
    statusCounts === undefined
      ? null
      : [
          {
            label: msg({ context: "pull request state" })`Merged`,
            value: statusCounts.merged,
            color: "var(--success)",
          },
          {
            label: msg({ context: "pull request state" })`Open`,
            value: statusCounts.open,
            color: "color-mix(in oklab, var(--foreground) 40%, var(--background))",
          },
          {
            label: msg({ context: "pull request state" })`Stopped`,
            value: statusCounts.stopped,
            color: "var(--warning)",
          },
          {
            label: msg({ context: "pull request state" })`Dropped`,
            value: statusCounts.dropped,
            color: "var(--destructive)",
          },
        ];

  return {
    totals: {
      prs: kpiPrs,
      merged: kpiMerged,
      mergeRate: kpiPrs > 0 ? kpiMerged / kpiPrs : 0,
      dispatches: report.counts.dispatches,
      reviews: report.counts.reviews,
    },
    statusSegments,
    leaders: {
      highestMergeRate,
      fewestFixRounds,
      mostUsed,
      highestPrecision,
      mostUniqueCatches,
    },
    models,
    modelColumns: {
      showStopped: models.some((row) => row.stopped > 0),
      showDropped: models.some((row) => row.dropped > 0),
      showRateLimited: models.some((row) => row.rateLimited > 0),
    },
    reviews,
    reviewColumns: {
      showBlocking: reviews.some((row) => row.blocking > 0),
      showWorthFixing: reviews.some((row) => row.worthFixing > 0),
      showRejected: reviews.some((row) => row.rejected > 0),
    },
    routing,
    routingColumns: {
      showRateLimits: routing.some((row) => row.rateLimits > 0),
    },
    harnessFallbacks: report.harnessFallbacks.map(({ name, count }) => ({
      key: name,
      label: formatHarnessFallback(name, resolve),
      count,
    })),
  };
}
