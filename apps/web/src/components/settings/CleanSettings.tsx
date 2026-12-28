import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { PLAYBOOKS } from "@t3tools/playbooks/registry";
import { useGT } from "gt-react";

import { cleanSettingsAvailable } from "../../state/playbooks";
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

export function CleanSettings() {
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
    !connectedEnvironments.every((target) => cleanSettingsAvailable(target.serverConfig))
  )
    return null;

  const section = setting("clean");
  const slashCommand = `/${PLAYBOOKS.clean.command}`;
  const skillCommand = `$${PLAYBOOKS.clean.command}`;

  return (
    <SettingsSection
      id={section.id}
      title={section.title}
      description={gt`Clean removes the repository's merged worktrees, then asks in the thread which of the other worktrees to remove. Start it with ${{ slashCommand }} or ${{ skillCommand }} in the composer.`}
    >
      <SettingsRow
        serverScoped
        settingKeys={["playbooks"]}
        title={gt`Offer ${{ slashCommand }}`}
        description={gt`Show ${{ slashCommand }} and ${{ skillCommand }} in the composer's / and $ menus.`}
        control={
          <Switch
            checked={playbooks.clean.enabled}
            onCheckedChange={(checked) =>
              updateSettings({ playbooks: { clean: { enabled: Boolean(checked) } } })
            }
            aria-label={gt`Offer ${{ slashCommand }}`}
          />
        }
      />
      <PlaybookInstructionsRow
        key={targets.map((target) => target.environmentId).join(",")}
        builtIn={PLAYBOOKS.clean.text}
        saved={playbooks.clean.instructions}
        writable={writable}
        description={gt`The instructions Clean follows.`}
        resetAriaLabel={gt`Reset the Clean playbook to the built-in text`}
        textareaAriaLabel={gt`Clean playbook`}
        onSave={(instructions, onFailed) =>
          updateSettings(
            { playbooks: { clean: { instructions } } },
            onFailed === undefined ? undefined : { onFailed },
          )
        }
      />
    </SettingsSection>
  );
}
