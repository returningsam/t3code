import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, PrOutcomeReport, ProviderDriverKind } from "@t3tools/contracts";
import { formatCount, formatPercent } from "@t3tools/shared/usageFormat";
import { T, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { prOutcomeReport } from "../../state/prOutcomes";
import { useEnvironmentQuery } from "../../state/query";
import type { EnvironmentUsageStatus } from "../../state/usage";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import {
  buildPrOutcomesView,
  type HarnessFallbackViewRow,
  type ModelOutcomeRow,
  type PrOutcomeProviderInfo,
  type ReviewModelRow,
  type RoutingViewRow,
} from "./prOutcomesView";
import { useHasPrOutcomes } from "./usePrOutcomesTab";
import { UsageShareBar } from "./UsageShareBar";

const ALL_REPOS = "";

function toggleExpandedKey(current: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function UsagePrOutcomes({
  environments: selectedEnvironments,
  days,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly days: number;
}) {
  const hasPrOutcomes = useHasPrOutcomes();
  const environments = selectedEnvironments.filter((environment) =>
    hasPrOutcomes(environment.environmentId),
  );
  if (environments.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>No selected environment has Labs → Worktree workflow on, which PR outcomes need.</T>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-10">
      {environments.map((environment) =>
        environment.canReadDiagnostics ? (
          <EnvironmentPrOutcomes
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environments.length > 1 ? environment.label : null}
            days={days}
          />
        ) : (
          <p key={environment.environmentId} className="text-sm text-muted-foreground">
            {environment.error}
          </p>
        ),
      )}
    </div>
  );
}

function EnvironmentPrOutcomes({
  environmentId,
  label,
  days,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly days: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const [repo, setRepo] = useState(ALL_REPOS);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const providers = presentationsWithProviders.get(environmentId)?.serverConfig?.providers ?? [];
  const { data, error } = useEnvironmentQuery(
    prOutcomeReport({
      environmentId,
      input: repo === ALL_REPOS ? { days } : { days, repo },
    }),
    m,
  );
  const repos = data?.repos ?? [];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex min-h-7 items-center justify-between gap-3">
        {label === null ? (
          <span />
        ) : (
          <h2 className="text-sm font-medium text-foreground">{label}</h2>
        )}
        <Select value={repo} onValueChange={(value) => setRepo(value ?? ALL_REPOS)}>
          <SelectTrigger
            aria-label={gt`Repository`}
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>{repo === ALL_REPOS ? gt`All repositories` : repo}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={ALL_REPOS}>
              <T>All repositories</T>
            </SelectItem>
            {(repos.includes(repo) || repo === ALL_REPOS ? repos : [repo, ...repos]).map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {error !== null ? (
        <p className="py-12 text-center text-sm text-muted-foreground">{error}</p>
      ) : data === null ? (
        <PrOutcomesSkeleton />
      ) : data.counts.dispatches + data.counts.reviews + data.counts.prOutcomes === 0 ? (
        <div className="flex flex-col gap-1 py-12 text-center text-sm text-muted-foreground">
          <p>
            <T>No PR outcomes were recorded in this window.</T>
          </p>
          <p className="text-xs">
            <T>
              Agents record them with the <code>record_pr_outcome</code> tool as they dispatch,
              review, and ship pull requests.
            </T>
          </p>
        </div>
      ) : (
        <PrOutcomesReport report={data} providers={providers} />
      )}
    </div>
  );
}

function PrOutcomesReport({
  report,
  providers,
}: {
  readonly report: PrOutcomeReport;
  readonly providers: readonly PrOutcomeProviderInfo[];
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [expandedModels, setExpandedModels] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedReviews, setExpandedReviews] = useState<ReadonlySet<string>>(() => new Set());

  const view = buildPrOutcomesView(report, providers, m);
  const count = (value: number) => formatCount(value, locale);
  const percent = (value: number | null) =>
    value === null ? "-" : formatPercent(value / 100, 1, locale);
  const fixRounds = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 2 });
  const prsCountLabel = (value: number) => {
    const formatted = count(value);
    return gt`${plural(
      { count: value },
      { one: part`${{ formatted }} PR`, other: part`${{ formatted }} PRs` },
    )}`;
  };
  const runsCountLabel = (value: number) => {
    const formatted = count(value);
    return gt`${plural(
      { count: value },
      { one: part`${{ formatted }} run`, other: part`${{ formatted }} runs` },
    )}`;
  };
  const { totals, leaders } = view;
  const { mixedThreeReviewer: mixed, piLocal } = report;

  const mergeRateEntries: LeaderCardItem[] = leaders.highestMergeRate.map((entry) => ({
    key: entry.key,
    driverKind: entry.driverKind,
    driverLabel: entry.driverLabel,
    modelLabel: entry.modelLabel,
    effortLabel: entry.effortIsUnknown ? null : entry.effortLabel,
    qualifier: entry.qualifier,
    value: formatPercent(entry.mergeRate, 1, locale),
    subtext: gt`${{ merged: count(entry.merged) }} of ${{ prs: prsCountLabel(entry.prs) }}`,
  }));

  const fixRoundEntries: LeaderCardItem[] = leaders.fewestFixRounds.map((entry) => ({
    key: entry.key,
    driverKind: entry.driverKind,
    driverLabel: entry.driverLabel,
    modelLabel: entry.modelLabel,
    effortLabel: entry.effortIsUnknown ? null : entry.effortLabel,
    qualifier: entry.qualifier,
    value: fixRounds(entry.avgFixRounds),
    subtext: prsCountLabel(entry.prs),
  }));

  const mostUsedEntries: LeaderCardItem[] = leaders.mostUsed.map((entry) => ({
    key: entry.key,
    driverKind: entry.driverKind,
    driverLabel: entry.driverLabel,
    modelLabel: entry.modelLabel,
    effortLabel: entry.effortIsUnknown ? null : entry.effortLabel,
    qualifier: entry.qualifier,
    value: prsCountLabel(entry.prs),
    subtext: gt`${{ merged: count(entry.merged) }} merged`,
  }));

  const precisionEntries: LeaderCardItem[] = leaders.highestPrecision.map((entry) => ({
    key: entry.key,
    driverKind: null,
    driverLabel: entry.familyLabel,
    modelLabel: entry.modelLabel,
    effortLabel: entry.effortIsUnknown ? null : entry.effortLabel,
    qualifier: entry.qualifier,
    value: entry.precision === null ? "-" : formatPercent(entry.precision, 1, locale),
    subtext: `${count(entry.confirmed)}/${count(entry.judged)} · ${runsCountLabel(entry.runs)}`,
  }));

  const uniqueCatchEntries: LeaderCardItem[] = leaders.mostUniqueCatches.map((entry) => ({
    key: entry.key,
    driverKind: null,
    driverLabel: entry.familyLabel,
    modelLabel: entry.modelLabel,
    effortLabel: entry.effortIsUnknown ? null : entry.effortLabel,
    qualifier: entry.qualifier,
    value: count(entry.uniqueConfirmed),
    subtext: runsCountLabel(entry.runs),
  }));

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-5">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4">
          <Figure label={gt`Pull requests`} value={count(totals.prs)} />
          <Figure
            label={gt({ context: "pull request state" })`Merged`}
            value={count(totals.merged)}
            aside={totals.prs > 0 ? formatPercent(totals.mergeRate, 1, locale) : undefined}
          />
          <Figure label={gt`Dispatches`} value={count(totals.dispatches)} />
          <Figure label={gt`Review runs`} value={count(totals.reviews)} />
        </dl>
        {totals.prs > 0 ? (
          <UsageShareBar
            label={gt`Pull request status`}
            segments={view.statusSegments}
            format={count}
          />
        ) : null}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Leaders</T>
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <LeaderCard
            className="lg:col-span-2"
            title={gt`Highest merge rate`}
            threshold={gt`3+ PRs`}
            entries={mergeRateEntries}
            empty={gt`No model has at least 3 PRs yet.`}
          />
          <LeaderCard
            className="lg:col-span-2"
            title={gt`Fewest fix rounds`}
            threshold={gt`3+ PRs`}
            entries={fixRoundEntries}
            empty={gt`No model has at least 3 PRs yet.`}
          />
          <LeaderCard
            className="lg:col-span-2"
            title={gt`Most used`}
            threshold={gt`3+ PRs`}
            entries={mostUsedEntries}
            empty={gt`No model has at least 3 PRs yet.`}
          />
          <LeaderCard
            className="lg:col-span-3"
            title={gt`Highest precision`}
            threshold={gt`3+ runs · 10+ judged`}
            entries={precisionEntries}
            empty={gt`No model has at least 3 runs and 10 judged findings yet.`}
          />
          <LeaderCard
            className="lg:col-span-3"
            title={gt`Most unique catches`}
            threshold={gt`3+ runs`}
            entries={uniqueCatchEntries}
            empty={gt`No model has at least 3 review runs yet.`}
          />
        </div>
      </section>

      <OutcomesByModelTable
        rows={view.models}
        columns={view.modelColumns}
        expanded={expandedModels}
        onToggle={(key) => setExpandedModels((current) => toggleExpandedKey(current, key))}
        count={count}
        fixRounds={fixRounds}
        locale={locale}
      />

      <ReviewFindingsTable
        rows={view.reviews}
        columns={view.reviewColumns}
        expanded={expandedReviews}
        onToggle={(key) => setExpandedReviews((current) => toggleExpandedKey(current, key))}
        count={count}
        locale={locale}
        footer={
          mixed.confirmed === 0 && piLocal.runs === 0 ? undefined : (
            <>
              {mixed.confirmed > 0 ? (
                <p>
                  {gt`In mixed three-reviewer runs, ${{ share: percent(mixed.share) }} of confirmed catches came only from a family other than the implementer's (${{ unique: count(mixed.nonImplementerUnique) }} of ${{ confirmed: count(mixed.confirmed) }}).`}
                </p>
              ) : null}
              {piLocal.runs > 0 ? (
                <p>
                  {gt`Local model reviews fell back in ${{ share: percent(piLocal.share) }} of runs (${{ fallbacks: count(piLocal.fallbacks) }} of ${{ runs: count(piLocal.runs) }}).`}
                </p>
              ) : null}
            </>
          )
        }
      />

      <RoutingTable
        rows={view.routing}
        showRateLimits={view.routingColumns.showRateLimits}
        count={count}
        percent={percent}
      />

      {view.harnessFallbacks.length > 0 ? (
        <HarnessFallbacksTable rows={view.harnessFallbacks} count={count} />
      ) : null}
    </div>
  );
}

function Figure({
  label,
  value,
  aside,
}: {
  readonly label: string;
  readonly value: string;
  readonly aside?: string | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="flex items-baseline gap-1.5 text-base font-medium text-foreground tabular-nums">
        <span>{value}</span>
        {aside === undefined ? null : (
          <span className="text-xs font-normal text-muted-foreground tabular-nums">{aside}</span>
        )}
      </dd>
    </div>
  );
}

interface LeaderCardItem {
  readonly key: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly driverLabel: string;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly qualifier: string | null;
  readonly value: string;
  readonly subtext: string;
}

function LeaderCard({
  title,
  threshold,
  entries,
  empty,
  className,
}: {
  readonly title: string;
  readonly threshold: string;
  readonly entries: readonly LeaderCardItem[];
  readonly empty: string;
  readonly className?: string;
}) {
  const leader = entries[0];
  const runnersUp = entries.slice(1);
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between rounded-lg border border-border/60 p-4",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="truncate text-xs font-medium text-muted-foreground">{title}</h3>
          <span className="shrink-0 text-2xs text-muted-foreground/80 tabular-nums">
            {threshold}
          </span>
        </div>
        {leader === undefined ? (
          <p className="py-1 text-xs text-muted-foreground">{empty}</p>
        ) : (
          <div className="flex flex-col gap-0.5">
            <div className="flex items-baseline justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {leader.driverKind === null ? null : (
                  <ProviderInstanceIcon
                    driverKind={leader.driverKind}
                    displayName={leader.driverLabel}
                    size="compact"
                    indicatorBackground="var(--background)"
                    className="size-3.5"
                    iconClassName="size-3.5"
                  />
                )}
                <span className="truncate text-sm font-medium text-foreground">
                  {leader.modelLabel}
                </span>
                {leader.effortLabel === null ? null : (
                  <Badge variant="secondary" size="sm">
                    {leader.effortLabel}
                  </Badge>
                )}
              </div>
              <span className="shrink-0 text-lg font-semibold text-foreground tabular-nums">
                {leader.value}
              </span>
            </div>
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="truncate tabular-nums">
                {leader.qualifier === null
                  ? leader.subtext
                  : `${leader.qualifier} · ${leader.subtext}`}
              </span>
            </div>
          </div>
        )}
      </div>
      {runnersUp.length > 0 ? (
        <ol className="mt-3 flex flex-col gap-1.5 border-t border-border/50 pt-2.5">
          {runnersUp.map((entry, index) => (
            <li key={entry.key} className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="w-3 shrink-0 text-muted-foreground tabular-nums">{index + 2}</span>
                <span className="truncate text-foreground">{entry.modelLabel}</span>
                {entry.qualifier === null ? null : (
                  <span className="truncate text-muted-foreground">{entry.qualifier}</span>
                )}
                {entry.effortLabel === null ? null : (
                  <span className="shrink-0 text-muted-foreground">{entry.effortLabel}</span>
                )}
              </div>
              <span className="shrink-0 text-muted-foreground tabular-nums">{entry.value}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function TableSection({
  title,
  label,
  footer,
  children,
}: {
  readonly title: string;
  readonly label: string;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-medium text-foreground">{title}</h2>
      <div
        className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        role="region"
        aria-label={label}
        tabIndex={0}
      >
        {children}
      </div>
      {footer === undefined ? null : (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">{footer}</div>
      )}
    </section>
  );
}

function MergeRateCell({
  prs,
  mergeRate,
  color,
  isLowSample,
  locale,
}: {
  readonly prs: number;
  readonly mergeRate: number;
  readonly color: string;
  readonly isLowSample: boolean;
  readonly locale: string;
}) {
  if (prs === 0) return <span className="text-muted-foreground">-</span>;
  const width = `${Math.max(0, Math.min(100, Math.round(mergeRate * 100)))}%`;
  return (
    <span
      className={cn(
        "inline-flex items-center justify-end gap-2 tabular-nums",
        isLowSample && "opacity-55",
      )}
    >
      <span aria-hidden className="h-1.5 w-16 overflow-hidden rounded-full bg-muted">
        <span className="block h-full rounded-full" style={{ width, backgroundColor: color }} />
      </span>
      <span className="w-12 text-right">{formatPercent(mergeRate, 1, locale)}</span>
    </span>
  );
}

function OutcomesByModelTable({
  rows,
  columns,
  expanded,
  onToggle,
  count,
  fixRounds,
  locale,
}: {
  readonly rows: readonly ModelOutcomeRow[];
  readonly columns: {
    readonly showStopped: boolean;
    readonly showDropped: boolean;
    readonly showRateLimited: boolean;
  };
  readonly expanded: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly count: (value: number) => string;
  readonly fixRounds: (value: number) => string;
  readonly locale: string;
}) {
  const gt = useGT();
  const columnCount =
    5 + Number(columns.showStopped) + Number(columns.showDropped) + Number(columns.showRateLimited);

  return (
    <TableSection
      title={gt`Outcomes by model`}
      label={gt`PR outcomes by provider, model, and effort`}
    >
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="w-full py-2 pl-2 text-left font-normal">{gt`Model`}</th>
            <th className="py-2 pl-4 text-right font-normal">{gt`PRs`}</th>
            <th className="py-2 pl-4 text-right font-normal">
              {gt({ context: "pull request state" })`Merged`}
            </th>
            <th className="py-2 pl-4 text-right font-normal">{gt`Merge rate`}</th>
            {columns.showStopped ? (
              <th className="py-2 pl-4 text-right font-normal">
                {gt({ context: "pull request state" })`Stopped`}
              </th>
            ) : null}
            {columns.showDropped ? (
              <th className="py-2 pl-4 text-right font-normal">
                {gt({ context: "pull request state" })`Dropped`}
              </th>
            ) : null}
            {columns.showRateLimited ? (
              <th className="py-2 pl-4 text-right font-normal">{gt`Rate limited`}</th>
            ) : null}
            <th className="py-2 pr-2 pl-4 text-right font-normal">{gt`Avg fix rounds`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columnCount} className="py-6 text-center text-muted-foreground">
                {gt`No PR events in this window.`}
              </td>
            </tr>
          ) : (
            rows.map((row) => {
              const canExpand = row.efforts.length > 1;
              const isExpanded = canExpand && expanded.has(row.key);
              const singleEffort =
                row.efforts.length === 1 && !row.efforts[0]!.effortIsUnknown
                  ? row.efforts[0]!.effortLabel
                  : null;
              return (
                <Fragment key={row.key}>
                  <tr className="border-b border-border/50 transition-colors hover:bg-muted/50">
                    <td className="py-2.5 pl-2 text-left whitespace-normal">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {canExpand ? (
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              onClick={() => onToggle(row.key)}
                              className="group inline-flex cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:underline"
                            >
                              <ChevronRightIcon
                                className={cn(
                                  "size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground",
                                  isExpanded && "rotate-90",
                                )}
                                aria-hidden
                              />
                              {row.driverKind === null ? null : (
                                <ProviderInstanceIcon
                                  driverKind={row.driverKind}
                                  displayName={row.driverLabel}
                                  size="compact"
                                  indicatorBackground="var(--background)"
                                  className="size-4"
                                  iconClassName="size-3.5"
                                />
                              )}
                              <span
                                className={cn(
                                  "font-medium group-hover:underline",
                                  row.modelIsUnknown ? "text-muted-foreground" : "text-foreground",
                                )}
                              >
                                {row.modelLabel}
                              </span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1.5">
                              <span aria-hidden className="size-4 shrink-0" />
                              {row.driverKind === null ? null : (
                                <ProviderInstanceIcon
                                  driverKind={row.driverKind}
                                  displayName={row.driverLabel}
                                  size="compact"
                                  indicatorBackground="var(--background)"
                                  className="size-4"
                                  iconClassName="size-3.5"
                                />
                              )}
                              <span
                                className={cn(
                                  "font-medium",
                                  row.modelIsUnknown ? "text-muted-foreground" : "text-foreground",
                                )}
                              >
                                {row.modelLabel}
                              </span>
                            </span>
                          )}
                          {singleEffort === null ? null : (
                            <Badge variant="secondary" size="sm">
                              {singleEffort}
                            </Badge>
                          )}
                          {row.providerIsUnknown ? null : row.instanceLabels.length > 1 ? (
                            <SharedTooltipTrigger
                              render={
                                <span
                                  tabIndex={0}
                                  className="text-xs text-muted-foreground underline decoration-dotted underline-offset-2 outline-none focus-visible:text-foreground"
                                />
                              }
                              label={row.instanceLabels.join(", ")}
                            >
                              {row.driverLabel}
                            </SharedTooltipTrigger>
                          ) : (
                            <span className="text-xs text-muted-foreground">{row.driverLabel}</span>
                          )}
                        </div>
                        {canExpand ? (
                          <p className="pl-5.5 text-xs text-muted-foreground">
                            {row.efforts.map((effort, index) => (
                              <Fragment key={effort.key}>
                                {index > 0 ? <span aria-hidden> · </span> : null}
                                <span className="tabular-nums">
                                  {effort.effortLabel} ({count(effort.prs)})
                                </span>
                              </Fragment>
                            ))}
                          </p>
                        ) : null}
                      </div>
                    </td>
                    <td className="py-2.5 pl-4 text-right text-foreground tabular-nums">
                      {count(row.prs)}
                    </td>
                    <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                      {count(row.merged)}
                    </td>
                    <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                      <MergeRateCell
                        prs={row.prs}
                        mergeRate={row.mergeRate}
                        color={row.color}
                        isLowSample={row.isLowSample}
                        locale={locale}
                      />
                    </td>
                    {columns.showStopped ? (
                      <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                        {count(row.stopped)}
                      </td>
                    ) : null}
                    {columns.showDropped ? (
                      <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                        {count(row.dropped)}
                      </td>
                    ) : null}
                    {columns.showRateLimited ? (
                      <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                        {count(row.rateLimited)}
                      </td>
                    ) : null}
                    <td className="py-2.5 pr-2 pl-4 text-right text-muted-foreground tabular-nums">
                      {fixRounds(row.avgFixRounds)}
                    </td>
                  </tr>
                  {isExpanded
                    ? row.efforts.map((effort) => (
                        <tr
                          key={`${row.key}\0${effort.key}`}
                          className="border-b border-border/40 bg-muted/25 text-xs"
                        >
                          <td className="py-2 pl-10 text-left text-muted-foreground">
                            {effort.effortLabel}
                          </td>
                          <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                            {count(effort.prs)}
                          </td>
                          <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                            {count(effort.merged)}
                          </td>
                          <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                            <MergeRateCell
                              prs={effort.prs}
                              mergeRate={effort.mergeRate}
                              color={row.color}
                              isLowSample={effort.isLowSample}
                              locale={locale}
                            />
                          </td>
                          {columns.showStopped ? (
                            <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                              {count(effort.stopped)}
                            </td>
                          ) : null}
                          {columns.showDropped ? (
                            <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                              {count(effort.dropped)}
                            </td>
                          ) : null}
                          {columns.showRateLimited ? (
                            <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                              {count(effort.rateLimited)}
                            </td>
                          ) : null}
                          <td className="py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums">
                            {fixRounds(effort.avgFixRounds)}
                          </td>
                        </tr>
                      ))
                    : null}
                </Fragment>
              );
            })
          )}
        </tbody>
      </table>
    </TableSection>
  );
}

function PrecisionCell({
  confirmed,
  judged,
  precision,
  isLowSample,
  count,
  locale,
  lowSampleLabel,
}: {
  readonly confirmed: number;
  readonly judged: number;
  readonly precision: number | null;
  readonly isLowSample: boolean;
  readonly count: (value: number) => string;
  readonly locale: string;
  readonly lowSampleLabel: string;
}) {
  if (precision === null || judged === 0) return <span>-</span>;
  const content = (
    <span
      className={cn("inline-flex items-baseline gap-1 tabular-nums", isLowSample && "opacity-60")}
    >
      <span>{formatPercent(precision, 1, locale)}</span>
      <span className="text-2xs text-muted-foreground/80">
        {count(confirmed)}/{count(judged)}
      </span>
    </span>
  );
  if (!isLowSample) return content;
  return (
    <SharedTooltipTrigger
      render={<span tabIndex={0} className="inline-flex outline-none" />}
      label={lowSampleLabel}
    >
      {content}
    </SharedTooltipTrigger>
  );
}

function ReviewFindingsTable({
  rows,
  columns,
  expanded,
  onToggle,
  count,
  locale,
  footer,
}: {
  readonly rows: readonly ReviewModelRow[];
  readonly columns: {
    readonly showBlocking: boolean;
    readonly showWorthFixing: boolean;
    readonly showRejected: boolean;
  };
  readonly expanded: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly count: (value: number) => string;
  readonly locale: string;
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const lowSampleLabel = gt`Small sample: fewer than 10 judged findings.`;
  const columnCount =
    5 +
    Number(columns.showBlocking) +
    Number(columns.showWorthFixing) +
    Number(columns.showRejected);

  return (
    <TableSection
      title={gt`Review findings`}
      label={gt`Review findings by model family, model, and lens`}
      footer={footer}
    >
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="w-full py-2 pl-2 text-left font-normal">{gt`Model`}</th>
            <th className="py-2 pl-4 text-right font-normal">{gt`Runs`}</th>
            <th className="py-2 pl-4 text-right font-normal">{gt`Proposed`}</th>
            {columns.showBlocking ? (
              <th className="py-2 pl-4 text-right font-normal">{gt`Blocking`}</th>
            ) : null}
            {columns.showWorthFixing ? (
              <th className="py-2 pl-4 text-right font-normal">{gt`Worth fixing`}</th>
            ) : null}
            {columns.showRejected ? (
              <th className="py-2 pl-4 text-right font-normal">{gt`Rejected`}</th>
            ) : null}
            <th className="py-2 pl-4 text-right font-normal">{gt`Precision`}</th>
            <th className="py-2 pr-2 pl-4 text-right font-normal">{gt`Unique`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columnCount} className="py-6 text-center text-muted-foreground">
                {gt`No reviews in this window.`}
              </td>
            </tr>
          ) : (
            rows.map((row) => {
              const isExpanded = row.canExpand && expanded.has(row.key);
              const singleEffort =
                row.efforts.length === 1 && !row.efforts[0]!.isUnknown
                  ? row.efforts[0]!.label
                  : null;
              return (
                <Fragment key={row.key}>
                  <tr className="border-b border-border/50 transition-colors hover:bg-muted/50">
                    <td className="py-2.5 pl-2 text-left whitespace-normal">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {row.canExpand ? (
                            <button
                              type="button"
                              aria-expanded={isExpanded}
                              onClick={() => onToggle(row.key)}
                              className="group inline-flex cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:underline"
                            >
                              <ChevronRightIcon
                                className={cn(
                                  "size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground",
                                  isExpanded && "rotate-90",
                                )}
                                aria-hidden
                              />
                              <span
                                className={cn(
                                  "font-medium group-hover:underline",
                                  row.modelIsUnknown ? "text-muted-foreground" : "text-foreground",
                                )}
                              >
                                {row.modelLabel}
                              </span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1.5">
                              <span aria-hidden className="size-4 shrink-0" />
                              <span
                                className={cn(
                                  "font-medium",
                                  row.modelIsUnknown ? "text-muted-foreground" : "text-foreground",
                                )}
                              >
                                {row.modelLabel}
                              </span>
                            </span>
                          )}
                          {singleEffort === null ? null : (
                            <Badge variant="secondary" size="sm">
                              {singleEffort}
                            </Badge>
                          )}
                          {row.familyIsUnknown ? null : (
                            <span className="text-xs text-muted-foreground">{row.familyLabel}</span>
                          )}
                        </div>
                        {row.efforts.length > 1 ? (
                          <p className="pl-5.5 text-xs text-muted-foreground">
                            {row.efforts.map((effort, index) => (
                              <Fragment key={effort.key}>
                                {index > 0 ? <span aria-hidden> · </span> : null}
                                <span className="tabular-nums">
                                  {effort.label} ({count(effort.runs)})
                                </span>
                              </Fragment>
                            ))}
                          </p>
                        ) : null}
                      </div>
                    </td>
                    <td className="py-2.5 pl-4 text-right text-foreground tabular-nums">
                      {count(row.runs)}
                    </td>
                    <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                      {count(row.proposed)}
                    </td>
                    {columns.showBlocking ? (
                      <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                        {count(row.blocking)}
                      </td>
                    ) : null}
                    {columns.showWorthFixing ? (
                      <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                        {count(row.worthFixing)}
                      </td>
                    ) : null}
                    {columns.showRejected ? (
                      <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                        {count(row.rejected)}
                      </td>
                    ) : null}
                    <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                      <PrecisionCell
                        confirmed={row.confirmed}
                        judged={row.judged}
                        precision={row.precision}
                        isLowSample={row.isLowSample}
                        count={count}
                        locale={locale}
                        lowSampleLabel={lowSampleLabel}
                      />
                    </td>
                    <td className="py-2.5 pr-2 pl-4 text-right text-muted-foreground tabular-nums">
                      {count(row.uniqueConfirmed)}
                    </td>
                  </tr>
                  {isExpanded
                    ? row.breakdowns.map((breakdown) => (
                        <tr
                          key={`${row.key}\0${breakdown.key}`}
                          className="border-b border-border/40 bg-muted/25 text-xs"
                        >
                          <td className="py-2 pl-10 text-left text-muted-foreground">
                            {breakdown.effortIsUnknown
                              ? breakdown.lensLabel
                              : `${breakdown.effortLabel} · ${breakdown.lensLabel}`}
                          </td>
                          <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                            {count(breakdown.runs)}
                          </td>
                          <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                            {count(breakdown.proposed)}
                          </td>
                          {columns.showBlocking ? (
                            <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                              {count(breakdown.blocking)}
                            </td>
                          ) : null}
                          {columns.showWorthFixing ? (
                            <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                              {count(breakdown.worthFixing)}
                            </td>
                          ) : null}
                          {columns.showRejected ? (
                            <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                              {count(breakdown.rejected)}
                            </td>
                          ) : null}
                          <td className="py-2 pl-4 text-right text-muted-foreground tabular-nums">
                            <PrecisionCell
                              confirmed={breakdown.confirmed}
                              judged={breakdown.judged}
                              precision={breakdown.precision}
                              isLowSample={breakdown.isLowSample}
                              count={count}
                              locale={locale}
                              lowSampleLabel={lowSampleLabel}
                            />
                          </td>
                          <td className="py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums">
                            {count(breakdown.uniqueConfirmed)}
                          </td>
                        </tr>
                      ))
                    : null}
                </Fragment>
              );
            })
          )}
        </tbody>
      </table>
    </TableSection>
  );
}

function RoutingTable({
  rows,
  showRateLimits,
  count,
  percent,
}: {
  readonly rows: readonly RoutingViewRow[];
  readonly showRateLimits: boolean;
  readonly count: (value: number) => string;
  readonly percent: (value: number | null) => string;
}) {
  const gt = useGT();
  const columnCount = showRateLimits ? 5 : 4;
  return (
    <TableSection title={gt`Routing`} label={gt`Dispatches by provider and routing reason`}>
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="py-2 pl-2 text-left font-normal">{gt`Provider`}</th>
            <th className="w-full py-2 pl-4 text-left font-normal">{gt`Reason`}</th>
            <th className="py-2 pl-4 text-right font-normal">{gt`Dispatches`}</th>
            <th className={cn("py-2 pl-4 text-right font-normal", !showRateLimits && "pr-2")}>
              {gt`Avg quota left`}
            </th>
            {showRateLimits ? (
              <th className="py-2 pr-2 pl-4 text-right font-normal">{gt`Rate limits`}</th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columnCount} className="py-6 text-center text-muted-foreground">
                {gt`No dispatches in this window.`}
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr
                key={row.key}
                className="border-b border-border/50 transition-colors hover:bg-muted/50"
              >
                <td className="py-2.5 pl-2 text-left">
                  <span
                    className={cn(
                      "inline-flex items-center gap-2",
                      row.provider.isUnknown ? "text-muted-foreground" : "text-foreground",
                    )}
                  >
                    {row.provider.driverKind === null ? null : (
                      <ProviderInstanceIcon
                        driverKind={row.provider.driverKind}
                        displayName={row.provider.instanceLabel}
                        accentColor={row.provider.accentColor}
                        size="compact"
                        indicatorBackground="var(--background)"
                        className="size-4"
                        iconClassName="size-3.5"
                      />
                    )}
                    <span>{row.provider.instanceLabel}</span>
                  </span>
                </td>
                <td
                  className={cn(
                    "py-2.5 pl-4 text-left whitespace-normal",
                    row.reasonIsUnknown ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  {row.reasonLabel}
                </td>
                <td className="py-2.5 pl-4 text-right text-muted-foreground tabular-nums">
                  {count(row.dispatches)}
                </td>
                <td
                  className={cn(
                    "py-2.5 pl-4 text-right text-muted-foreground tabular-nums",
                    !showRateLimits && "pr-2",
                  )}
                >
                  {percent(row.avgHeadroomLeft)}
                </td>
                {showRateLimits ? (
                  <td className="py-2.5 pr-2 pl-4 text-right text-muted-foreground tabular-nums">
                    {count(row.rateLimits)}
                  </td>
                ) : null}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </TableSection>
  );
}

function HarnessFallbacksTable({
  rows,
  count,
}: {
  readonly rows: readonly HarnessFallbackViewRow[];
  readonly count: (value: number) => string;
}) {
  const gt = useGT();
  return (
    <TableSection title={gt`Harness fallbacks`} label={gt`Harness fallbacks`}>
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="w-full py-2 pl-2 text-left font-normal">{gt`Fallback`}</th>
            <th className="py-2 pr-2 pl-4 text-right font-normal">{gt`Count`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.key}
              className="border-b border-border/50 transition-colors hover:bg-muted/50"
            >
              <td className="py-2.5 pl-2 text-left whitespace-normal text-foreground">
                {row.label}
              </td>
              <td className="py-2.5 pr-2 pl-4 text-right text-muted-foreground tabular-nums">
                {count(row.count)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableSection>
  );
}

function PrOutcomesSkeleton() {
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="flex flex-col gap-1">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-6 w-12" />
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-2 w-full" />
        </div>
      </div>
      <section className="flex flex-col gap-3">
        <Skeleton className="h-5 w-20" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
          {[0, 1, 2, 3, 4].map((index) => (
            <div
              key={index}
              className={cn(
                "flex flex-col gap-3 rounded-lg border border-border/60 p-4",
                index < 3 ? "lg:col-span-2" : "lg:col-span-3",
              )}
            >
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-3 w-24" />
            </div>
          ))}
        </div>
      </section>
      {[0, 1, 2].map((index) => (
        <section key={index} className="flex flex-col gap-3">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-36" />
        </section>
      ))}
    </div>
  );
}
