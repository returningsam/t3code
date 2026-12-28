import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { useGT } from "gt-react";

import { playbookSettingsAvailable } from "../../state/playbooks";
import { Switch } from "../ui/switch";
import { PlaybookInstructionsRow } from "./PlaybookInstructionsRow";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ReviewSettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const playbooks = useScopedSettings((settings) => settings.playbooks);
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments, targets } = useSettingsScope();
  const locked = connectedEnvironments.some((target) =>
    isManagedSettingPath(target.serverConfig?.managedPolicy, "playbooks"),
  );
  const writable = useScopedSettingsWriteAllowed() && !locked;
  if (
    connectedEnvironments.length === 0 ||
    !connectedEnvironments.every((target) => playbookSettingsAvailable(target.serverConfig))
  )
    return null;

  const section = setting("review");
  const slashCommand = `/${PLAYBOOKS.review.command}`;
  const skillCommand = `$${PLAYBOOKS.review.command}`;

  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      description={gt`Review runs independent read-only reviews over a branch or pull request and triages the findings. Start it with ${{ slashCommand }} or ${{ skillCommand }} in the composer.`}
    >
      <SettingsRow
        serverScoped
        settingKeys={["playbooks"]}
        title={gt`Offer ${{ slashCommand }}`}
        description={gt`Show ${{ slashCommand }} and ${{ skillCommand }} in the composer's / and $ menus.`}
        control={
          <Switch
            checked={playbooks.review.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ playbooks: { review: { enabled: Boolean(checked) } } })
            }
            aria-label={gt`Offer ${{ slashCommand }}`}
          />
        }
      />
      <PlaybookInstructionsRow
        key={targets.map((target) => target.environmentId).join(",")}
        builtIn={PLAYBOOKS.review.text}
        saved={playbooks.review.instructions}
        writable={writable}
        description={gt`The instructions Review follows. The reviewer settings above are added at the end.`}
        resetAriaLabel={gt`Reset the Review playbook to the built-in text`}
        textareaAriaLabel={gt`Review playbook`}
        onSave={(instructions, onFailed) =>
          updateSettings(
            { playbooks: { review: { instructions } } },
            onFailed === undefined ? undefined : { onFailed },
          )
        }
      />
    </SettingsSection>
  );
}
