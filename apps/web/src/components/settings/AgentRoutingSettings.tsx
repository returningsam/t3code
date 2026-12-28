import {
  AGENT_ROUTING_EFFORT_LEVELS,
  CALLER_MODEL,
  resolveAgentRoutingPolicy,
} from "@t3tools/agent-routing/policy";
import { effortControl, routingModelOptions } from "@t3tools/agent-routing/resolve";
import {
  AGENT_ROUTING_FLOOR_KEYS,
  AgentRoutingRole,
  type AgentRoutingCandidate,
  type AgentRoutingFloors,
} from "@t3tools/contracts/agentRouting";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Button } from "../ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const ROLE_LABELS: Record<AgentRoutingRole, string | Msg> = {
  "implementer-medium": msg("Implementer, medium"),
  "implementer-high": msg("Implementer, high"),
  "implementer-xhigh": msg("Implementer, extra high"),
  "reviewer-core": msg("Core reviewer"),
  "reviewer-risk": msg("Risk reviewer"),
  "reviewer-conventions": msg("Conventions reviewer"),
  shots: msg("Screenshots"),
  question: msg("Questions"),
};

const EFFORT_LABELS: Record<string, string | Msg> = {
  minimal: msg({ context: "reasoning level" })`Minimal`,
  low: msg({ context: "reasoning level" })`Low`,
  medium: msg({ context: "reasoning level" })`Medium`,
  high: msg({ context: "reasoning level" })`High`,
  xhigh: msg({ context: "reasoning level" })`Extra High`,
  max: msg({ context: "reasoning level" })`Max`,
};

const FLOORS: ReadonlyArray<{
  readonly key: keyof AgentRoutingFloors;
  readonly title: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    key: "hardFloorPercent",
    title: msg("Hard floor"),
    description: msg("Skip a model with this percent of its usage left or less."),
  },
  {
    key: "stickyFloorPercent",
    title: msg("Sticky floor"),
    description: msg("Stay on the caller's provider while it has at least this percent left."),
  },
  {
    key: "gapPoints",
    title: msg("Switch gap"),
    description: msg("Leave the caller's provider when another has this many more points left."),
  },
  {
    key: "tiePoints",
    title: msg("Tie margin"),
    description: msg("Within this many points of the best, prefer the shorter usage window."),
  },
];

const NO_EFFORT = "";
const MAX_CANDIDATES = 20;

function providerFor(providers: ReadonlyArray<ServerProvider>, name: string) {
  return (
    providers.find((provider) => provider.instanceId === name) ??
    providers.find((provider) => provider.driver === name)
  );
}

interface Choice {
  readonly value: string;
  readonly label: string;
}

function withCurrent(items: ReadonlyArray<Choice>, current: Choice) {
  return items.some((item) => item.value === current.value) ? items : [...items, current];
}

function withEffort({ provider, model }: AgentRoutingCandidate, effort: string | undefined) {
  return effort === undefined || effort === NO_EFFORT
    ? { provider, model }
    : { provider, model, effort };
}

function useCandidateChoices(providers: ReadonlyArray<ServerProvider>) {
  const gt = useGT();
  const m = useMessages();
  const callerModel = gt`Caller's model`;
  const providerItems = (candidate: AgentRoutingCandidate) =>
    withCurrent(
      providers
        .filter((provider) => provider.enabled)
        .map((provider) => ({
          value: provider.instanceId,
          label: provider.displayName ?? provider.instanceId,
        })),
      {
        value: candidate.provider,
        label: providerFor(providers, candidate.provider)?.displayName ?? candidate.provider,
      },
    );
  const modelItems = (candidate: AgentRoutingCandidate) => {
    const advertised = providerFor(providers, candidate.provider)?.models ?? [];
    const current = advertised.find((model) => model.slug === candidate.model);
    return withCurrent(
      [
        { value: CALLER_MODEL, label: callerModel },
        ...advertised.map((model) => ({ value: model.slug, label: model.name })),
      ],
      { value: candidate.model, label: current?.name ?? candidate.model },
    );
  };
  const effortItems = (candidate: AgentRoutingCandidate) => {
    const descriptors = providerFor(providers, candidate.provider)?.models.find(
      (model) => model.slug === candidate.model,
    )?.capabilities?.optionDescriptors;
    const control = effortControl(routingModelOptions(descriptors));
    const offered = descriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.id === control?.id,
    );
    const levels =
      offered?.type === "select"
        ? offered.options.map((choice) => ({ value: choice.id, label: choice.label }))
        : AGENT_ROUTING_EFFORT_LEVELS.map((level) => ({
            value: level,
            label: m(EFFORT_LABELS[level] ?? level),
          }));
    const effort = candidate.effort ?? NO_EFFORT;
    return withCurrent(
      [{ value: NO_EFFORT, label: gt({ context: "reasoning effort" })`Model default` }, ...levels],
      { value: effort, label: m(EFFORT_LABELS[effort] ?? effort) },
    );
  };
  return { providerItems, modelItems, effortItems };
}

function candidateSummary(
  candidate: AgentRoutingCandidate,
  choices: ReturnType<typeof useCandidateChoices>,
) {
  const label = (items: ReadonlyArray<Choice>, value: string) =>
    items.find((item) => item.value === value)?.label ?? value;
  return [
    label(choices.providerItems(candidate), candidate.provider),
    label(choices.modelItems(candidate), candidate.model),
    ...(candidate.effort === undefined
      ? []
      : [label(choices.effortItems(candidate), candidate.effort)]),
  ].join(" · ");
}

export function ChoiceSelect({
  items,
  value,
  label,
  disabled,
  onChange,
}: {
  readonly items: ReadonlyArray<Choice>;
  readonly value: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select
      items={items}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="xs" className="w-40" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function FloorField({
  label,
  value,
  disabled,
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly disabled: boolean;
  readonly onCommit: (value: number, onFailed: () => void) => void;
}) {
  const gt = useGT();
  const [revision, setRevision] = useState(0);
  return (
    <NumberField
      key={`${value}:${revision}`}
      defaultValue={value}
      min={0}
      max={100}
      step={1}
      size="sm"
      className="w-28"
      disabled={disabled}
      onValueCommitted={(next) => {
        const rounded = next === null ? value : Math.round(next);
        if (rounded === value) {
          if (next !== value) setRevision((current) => current + 1);
          return;
        }
        onCommit(rounded, () => setRevision((current) => current + 1));
      }}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={gt`Decrease ${{ label }}`} />
        <NumberFieldInput aria-label={label} onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={gt`Increase ${{ label }}`} />
      </NumberFieldGroup>
    </NumberField>
  );
}

export function AgentRoutingSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const overrides = useScopedSettings((settings) => settings.agentRouting);
  const updateSettings = useUpdateScopedSettings();
  const { environment, connectedEnvironments } = useSettingsScope();
  const locked = connectedEnvironments.some((target) =>
    isManagedSettingPath(target.serverConfig?.managedPolicy, "agentRouting"),
  );
  const writable = useScopedSettingsWriteAllowed() && !locked;
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment ? providersByEnvironment.get(environment.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const choices = useCandidateChoices(providers);
  const policy = resolveAgentRoutingPolicy(overrides);

  const saveCandidates = (role: AgentRoutingRole, candidates: AgentRoutingCandidate[]) =>
    updateSettings({
      agentRouting: {
        roles: { [role]: { followCaller: policy.roles[role].followCaller, candidates } },
      },
    });
  const floorsOverridden = AGENT_ROUTING_FLOOR_KEYS.some((key) => overrides[key] !== null);
  const section = setting("agent-routing");
  const floors = setting("agent-routing-floors");

  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      variant="plain"
      description={gt`Routing reads usage limits only when this server lets agents see them. That is off by default and is set in the server settings file, as described in the usage docs.`}
    >
      {AgentRoutingRole.literals.map((role) => {
        const roleLabel = m(ROLE_LABELS[role]);
        const candidates = policy.roles[role].candidates;
        const update = (index: number, next: AgentRoutingCandidate) =>
          saveCandidates(
            role,
            candidates.map((candidate, at) => (at === index ? next : candidate)),
          );
        const move = (index: number, offset: number) => {
          const next = [...candidates];
          const [moved] = next.splice(index, 1);
          next.splice(index + offset, 0, moved!);
          saveCandidates(role, next);
        };
        return (
          <FoldedSettingsSection
            key={role}
            id={`agent-routing-${role}`}
            title={roleLabel}
            summary={candidates[0] ? candidateSummary(candidates[0], choices) : null}
            control={
              writable && overrides.roles[role] !== null ? (
                <SettingResetButton
                  ariaLabel={gt`Reset ${{ role: roleLabel }} routing to default`}
                  onClick={() => updateSettings({ agentRouting: { roles: { [role]: null } } })}
                />
              ) : null
            }
          >
            {candidates.map((candidate, index) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- a list may repeat a candidate, and rows hold no state
                key={index}
                className="flex flex-wrap items-center gap-2 px-3 py-2 sm:px-4"
              >
                <ChoiceSelect
                  items={choices.providerItems(candidate)}
                  value={candidate.provider}
                  label={gt`Candidate ${{ position: index + 1 }} provider`}
                  disabled={!writable}
                  onChange={(provider) => {
                    const models = providerFor(providers, provider)?.models ?? [];
                    update(index, {
                      ...candidate,
                      provider,
                      model:
                        candidate.model === CALLER_MODEL ||
                        models.some((model) => model.slug === candidate.model)
                          ? candidate.model
                          : (models[0]?.slug ?? CALLER_MODEL),
                    });
                  }}
                />
                <ChoiceSelect
                  items={choices.modelItems(candidate)}
                  value={candidate.model}
                  label={gt`Candidate ${{ position: index + 1 }} model`}
                  disabled={!writable}
                  onChange={(model) => update(index, { ...candidate, model })}
                />
                <ChoiceSelect
                  items={choices.effortItems(candidate)}
                  value={candidate.effort ?? NO_EFFORT}
                  label={gt`Candidate ${{ position: index + 1 }} effort`}
                  disabled={!writable}
                  onChange={(effort) => update(index, withEffort(candidate, effort))}
                />
                <div className="ms-auto flex items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Move candidate ${{ position: index + 1 }} up`}
                    disabled={!writable || index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Move candidate ${{ position: index + 1 }} down`}
                    disabled={!writable || index === candidates.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Remove candidate ${{ position: index + 1 }}`}
                    disabled={!writable || candidates.length === 1}
                    onClick={() =>
                      saveCandidates(
                        role,
                        candidates.filter((_, at) => at !== index),
                      )
                    }
                  >
                    <XIcon />
                  </Button>
                </div>
              </div>
            ))}
            <div className="px-3 py-2 sm:px-4">
              <Button
                size="xs"
                variant="outline"
                disabled={!writable || candidates.length >= MAX_CANDIDATES}
                onClick={() => {
                  const provider = providers.find((entry) => entry.enabled);
                  saveCandidates(role, [
                    ...candidates,
                    provider === undefined
                      ? { ...candidates[candidates.length - 1]!, model: CALLER_MODEL }
                      : {
                          provider: provider.instanceId,
                          model: provider.models[0]?.slug ?? CALLER_MODEL,
                        },
                  ]);
                }}
              >
                <PlusIcon />
                {gt`Add candidate`}
              </Button>
            </div>
          </FoldedSettingsSection>
        );
      })}
      <FoldedSettingsSection
        id={floors.id}
        title={floors.title}
        summary={gt`Hard floor ${{ hard: policy.floors.hardFloorPercent }}%, sticky floor ${{ sticky: policy.floors.stickyFloorPercent }}%`}
        control={
          writable && floorsOverridden ? (
            <SettingResetButton
              ariaLabel={gt`Reset routing usage floors to default`}
              onClick={() =>
                updateSettings({
                  agentRouting: {
                    hardFloorPercent: null,
                    stickyFloorPercent: null,
                    gapPoints: null,
                    tiePoints: null,
                  },
                })
              }
            />
          ) : null
        }
      >
        {FLOORS.map((floor) => {
          const title = m(floor.title);
          return (
            <SettingsRow
              key={floor.key}
              serverScoped
              settingKeys={["agentRouting"]}
              title={title}
              description={m(floor.description)}
              control={
                <FloorField
                  label={title}
                  value={policy.floors[floor.key]}
                  disabled={!writable}
                  onCommit={(value, onFailed) =>
                    updateSettings({ agentRouting: { [floor.key]: value } }, { onFailed })
                  }
                />
              }
            />
          );
        })}
      </FoldedSettingsSection>
    </SettingsSection>
  );
}
