import { CALLER_MODEL } from "@t3tools/agent-routing/policy";
import {
  AUTOMATIC_PLAYBOOK_REVIEWER,
  isManagedSettingPath,
  MAX_PLAYBOOK_INSTRUCTIONS_LENGTH,
  MAX_PLAYBOOK_REVIEWERS,
  type PlaybookReviewer,
} from "@t3tools/contracts";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentProviders } from "../../state/environments";
import { playbookSettingsAvailable } from "../../state/playbooks";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ChoiceSelect, providerFor, useCandidateChoices } from "./AgentRoutingSettings";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const AUTOMATIC = "";
const BUILT_IN_INSTRUCTIONS = PLAYBOOKS.implement.text;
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
  const choices = useCandidateChoices(providers);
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
        description={gt`Independent reviews before the pull request opens. Automatic reviewers follow agent routing.`}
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
                    ...choices.providerItems(reviewer),
                  ]}
                  value={reviewer.provider ?? AUTOMATIC}
                  label={gt`Reviewer ${{ position }} provider`}
                  disabled={!writable}
                  onChange={(value) => {
                    if (value === AUTOMATIC) {
                      updateReviewer(index, AUTOMATIC_PLAYBOOK_REVIEWER);
                      return;
                    }
                    const provider = providerFor(providers, value);
                    const model =
                      provider?.models.find((entry) => entry.slug === reviewer.model)?.slug ??
                      provider?.models[0]?.slug;
                    if (provider && model) {
                      updateReviewer(index, { provider: provider.instanceId, model });
                    }
                  }}
                />
                {reviewer.provider === null ? null : (
                  <ChoiceSelect
                    items={choices
                      .modelItems(reviewer)
                      .filter((item) => item.value !== CALLER_MODEL)}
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
        saved={playbooks.implement.instructions}
        writable={writable}
        onSave={(instructions) => updateSettings({ playbooks: { implement: { instructions } } })}
      />
    </SettingsSection>
  );
}

function PlaybookInstructionsRow({
  saved,
  writable,
  onSave,
}: {
  readonly saved: string | null;
  readonly writable: boolean;
  readonly onSave: (instructions: string | null) => void;
}) {
  const gt = useGT();
  // An edit belongs to the saved text it started from; a save or remote change discards it.
  const [edit, setEdit] = useState<{ readonly from: string | null; readonly text: string }>();
  const text = edit?.from === saved ? edit.text : (saved ?? BUILT_IN_INSTRUCTIONS);
  const next = text.trim() === BUILT_IN_INSTRUCTIONS.trim() ? null : text;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["playbooks"]}
      title={gt`Playbook`}
      description={gt`The instructions Implement follows. The reviewer settings are added at the end.`}
      resetAction={
        saved !== null || next !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset the Implement playbook to the built-in text`}
            tooltip={gt`Reset to the built-in playbook`}
            onClick={() => {
              setEdit(undefined);
              if (saved !== null) onSave(null);
            }}
          />
        ) : null
      }
      control={
        <Button
          size="xs"
          disabled={!writable || next === saved || text.trim() === ""}
          onClick={() => onSave(next)}
        >
          {gt`Save`}
        </Button>
      }
    >
      <div className="mt-3 pb-3.5">
        <Textarea
          aria-label={gt`Implement playbook`}
          value={text}
          maxLength={MAX_PLAYBOOK_INSTRUCTIONS_LENGTH}
          disabled={!writable}
          spellCheck={false}
          onChange={(event) => setEdit({ from: saved, text: event.target.value })}
        />
      </div>
    </SettingsRow>
  );
}
