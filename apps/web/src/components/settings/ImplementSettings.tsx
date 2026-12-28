import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  AUTOMATIC_PLAYBOOK_REVIEWER,
  MAX_PLAYBOOK_REVIEWERS,
  type PlaybookReviewer,
} from "@t3tools/contracts/playbooks";
import type { ServerProvider } from "@t3tools/contracts/server";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { useGT } from "gt-react";

import { useEnvironmentProviders } from "../../state/environments";
import { playbookSettingsAvailable } from "../../state/playbooks";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Switch } from "../ui/switch";
import { ChoiceSelect } from "./AgentRoutingSettings";
import { PlaybookInstructionsRow } from "./PlaybookInstructionsRow";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const AUTOMATIC = "";

interface Choice {
  readonly value: string;
  readonly label: string;
}

const withCurrent = (items: ReadonlyArray<Choice>, current: Choice) =>
  items.some((item) => item.value === current.value) ? items : [...items, current];

const pinnable = (provider: ServerProvider) => provider.enabled && provider.models.length > 0;

const REVIEWER_COUNTS = Array.from({ length: MAX_PLAYBOOK_REVIEWERS }, (_, index) => ({
  value: String(index + 1),
  label: String(index + 1),
}));

export function ImplementSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const playbooks = useScopedSettings((settings) => settings.playbooks);
  const updateSettings = useUpdateScopedSettings();
  const { environment, connectedEnvironments, targets } = useSettingsScope();
  const locked = connectedEnvironments.some((target) =>
    isManagedSettingPath(target.serverConfig?.managedPolicy, "playbooks"),
  );
  const writable = useScopedSettingsWriteAllowed() && !locked;
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment ? providersByEnvironment.get(environment.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const providerItems = providers.filter(pinnable).map((provider) => ({
    value: provider.instanceId,
    label: provider.displayName ?? provider.instanceId,
  }));
  // Reviewer slots always store an instance id, so unlike routing candidates they match it exactly.
  const instance = (instanceId: string) =>
    providers.find((provider) => provider.instanceId === instanceId);
  if (
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every((target) => playbookSettingsAvailable(target.serverConfig))
  )
    return null;

  const reviewers = playbooks.reviewers;
  const saveReviewers = (next: ReadonlyArray<PlaybookReviewer>) =>
    updateSettings({ playbooks: { reviewers: next } });
  const updateReviewer = (index: number, next: PlaybookReviewer) =>
    saveReviewers(reviewers.map((reviewer, at) => (at === index ? next : reviewer)));
  const section = setting("implement");
  const automatic = gt`Automatic`;
  const reviewerProviderItems = (reviewer: PlaybookReviewer) => {
    if (reviewer.provider === null) return providerItems;
    const name = instance(reviewer.provider)?.displayName ?? reviewer.provider;
    return withCurrent(providerItems, {
      value: reviewer.provider,
      label: gt`${{ provider: name }} (unavailable)`,
    });
  };
  const reviewerModelItems = (instanceId: string, current: string) => {
    const models = instance(instanceId)?.models ?? [];
    return withCurrent(
      models.map((model) => ({ value: model.slug, label: model.name })),
      { value: current, label: current },
    );
  };

  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      description={gt`Implement makes a change, has agents review it, and opens a pull request. Start it with /implement or $implement in the composer.`}
    >
      <SettingsRow
        serverScoped
        settingKeys={["playbooks"]}
        title={gt`Offer Implement`}
        description={gt`Show Implement in the composer's / and $ menus.`}
        control={
          <Switch
            checked={playbooks.implement.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ playbooks: { implement: { enabled: Boolean(checked) } } })
            }
            aria-label={gt`Offer Implement`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["playbooks"]}
        title={gt`Reviewers`}
        description={gt`Independent reviews for Implement and Review. Automatic reviewers follow agent routing.`}
        control={
          <ChoiceSelect
            items={REVIEWER_COUNTS}
            value={String(reviewers.length)}
            label={gt`Number of reviewers`}
            disabled={!writable}
            onChange={(count) =>
              saveReviewers(
                Array.from(
                  { length: Number(count) },
                  (_, index) => reviewers[index] ?? AUTOMATIC_PLAYBOOK_REVIEWER,
                ),
              )
            }
          />
        }
      >
        <div className="space-y-2 pt-2 pb-2.5">
          {reviewers.map((reviewer, index) => {
            const position = index + 1;
            return (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- slots are positions, and rows hold no state
                key={index}
                className="flex flex-wrap items-center gap-2"
              >
                <span className="w-24 text-xs text-muted-foreground">
                  {gt`Reviewer ${{ position }}`}
                </span>
                <ChoiceSelect
                  items={[
                    { value: AUTOMATIC, label: automatic },
                    ...reviewerProviderItems(reviewer),
                  ]}
                  value={reviewer.provider ?? AUTOMATIC}
                  label={gt`Reviewer ${{ position }} provider`}
                  disabled={!writable}
                  onChange={(value) => {
                    if (value === AUTOMATIC) {
                      updateReviewer(index, AUTOMATIC_PLAYBOOK_REVIEWER);
                      return;
                    }
                    const provider = instance(value);
                    const model =
                      provider?.models.find((entry) => entry.slug === reviewer.model)?.slug ??
                      provider?.models[0]?.slug;
                    if (provider && pinnable(provider) && model) {
                      updateReviewer(index, { provider: provider.instanceId, model });
                    }
                  }}
                />
                {reviewer.provider === null ? null : (
                  <ChoiceSelect
                    items={reviewerModelItems(reviewer.provider, reviewer.model)}
                    value={reviewer.model}
                    label={gt`Reviewer ${{ position }} model`}
                    disabled={!writable}
                    onChange={(model) =>
                      updateReviewer(index, { provider: reviewer.provider, model })
                    }
                  />
                )}
              </div>
            );
          })}
        </div>
      </SettingsRow>
      <PlaybookInstructionsRow
        key={targets.map((target) => target.environmentId).join(",")}
        builtIn={PLAYBOOKS.implement.text}
        saved={playbooks.implement.instructions}
        writable={writable}
        description={gt`The instructions Implement follows. The reviewer settings are added at the end.`}
        resetAriaLabel={gt`Reset the Implement playbook to the built-in text`}
        textareaAriaLabel={gt`Implement playbook`}
        onSave={(instructions, onFailed) =>
          updateSettings(
            { playbooks: { implement: { instructions } } },
            onFailed === undefined ? undefined : { onFailed },
          )
        }
      />
    </SettingsSection>
  );
}
