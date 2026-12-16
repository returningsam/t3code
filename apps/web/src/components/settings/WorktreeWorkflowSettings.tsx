import { useGT } from "gt-react";

import { AgentRoutingSettings } from "./AgentRoutingSettings";
import { CoordinateSettings } from "./CoordinateSettings";
import { HeavyQueueSettings } from "./HeavyQueueSettings";
import { ImplementSettings } from "./ImplementSettings";
import { ProjectContainerLayoutSettings } from "./ProjectContainerLayoutSettings";
import { ReviewSettings } from "./ReviewSettings";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The Labs switch for the worktree workflow, with each of its features' settings nested under it. */
export function WorktreeWorkflowSettings() {
  const searchableSetting = useSearchableSetting();
  const enabled = useScopedSettings((settings) => settings.worktreeWorkflowEnabled);
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsSection id="worktree-workflow" title={gt`Worktree workflow`}>
      <SettingsRow
        serverScoped
        {...searchableSetting("worktree-workflow-tools")}
        settingKeys={["worktreeWorkflowEnabled"]}
        description={gt`Role-based agent routing, built-in workflows including Coordinate, the container worktree layout, the shared heavy-job queue, PR outcomes on the Usage page, and the Implement and /herd-review actions. Off keeps the standard behavior.`}
        control={
          <ScopedSwitch
            settingKeys={["worktreeWorkflowEnabled"]}
            checked={enabled}
            onCheckedChange={(checked) =>
              updateSettings({ worktreeWorkflowEnabled: Boolean(checked) })
            }
            aria-label={gt`Worktree workflow tools`}
          />
        }
      >
        {enabled ? (
          // Each feature adds its own settings group here.
          <div className="mt-2 mb-2 space-y-6 border-l-2 border-border/60 ps-3">
            <AgentRoutingSettings />
            <ProjectContainerLayoutSettings />
            <HeavyQueueSettings />
            <ImplementSettings />
            <ReviewSettings />
            <CoordinateSettings />
          </div>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
