import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { MAX_PLAYBOOK_INSTRUCTIONS_LENGTH } from "@t3tools/contracts/playbooks";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function PlaybookInstructionsRow({
  builtIn,
  saved,
  writable,
  description,
  resetAriaLabel,
  textareaAriaLabel,
  onSave,
}: {
  readonly builtIn: string;
  readonly saved: string | null;
  readonly writable: boolean;
  readonly description: string;
  readonly resetAriaLabel: string;
  readonly textareaAriaLabel: string;
  readonly onSave: (instructions: string | null, onFailed?: () => void) => void;
}) {
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const operators = useEnvironmentsWithScope(connectedEnvironments, AuthOrchestrationOperateScope);
  // Custom text tells agents what to run, so the server also asks for operate scope to save it.
  const editable =
    writable && connectedEnvironments.every((target) => operators.has(target.environmentId));
  // Null while the editor shows the saved text.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved ?? builtIn;
  const next = text.trim() === builtIn.trim() ? null : text;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["playbooks"]}
      title={gt`Playbook`}
      description={description}
      resetAction={
        saved !== null || next !== null ? (
          <SettingResetButton
            ariaLabel={resetAriaLabel}
            tooltip={gt`Reset to the built-in playbook`}
            disabled={!writable}
            onClick={() => {
              setDraft(null);
              if (saved !== null) onSave(null);
            }}
          />
        ) : null
      }
      control={
        <Button
          size="xs"
          disabled={!editable || next === saved || text.trim() === ""}
          onClick={() => {
            setDraft(null);
            onSave(next, () => setDraft(text));
          }}
        >
          {gt`Save`}
        </Button>
      }
    >
      <div className="mt-3 pb-3.5">
        <Textarea
          aria-label={textareaAriaLabel}
          value={text}
          maxLength={MAX_PLAYBOOK_INSTRUCTIONS_LENGTH}
          disabled={!editable}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
        />
      </div>
    </SettingsRow>
  );
}
