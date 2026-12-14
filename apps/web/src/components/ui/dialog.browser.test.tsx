import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  type ConfirmDialogChoice,
  requestConfirmDialogChoice,
  resetConfirmDialogForTests,
} from "~/confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { getDesktopUpdateInstallDialog } from "../desktopUpdate.logic";

const updateInstallDialog = (installWhenIdle: boolean) =>
  getDesktopUpdateInstallDialog({
    availableVersion: "1.2.3",
    downloadedVersion: "1.2.3",
    ...(installWhenIdle ? { installWhenIdle: true } : {}),
  }).options;

describe("dialog initial focus", () => {
  it.each([
    {
      label: "destructive opt-in",
      options: { variant: "destructive", initialFocus: "confirm" },
      focused: "Cancel",
      choice: "cancel",
    },
    {
      label: "opt-in",
      options: { initialFocus: "confirm" },
      focused: "Confirm",
      choice: "confirm",
    },
    {
      label: "restart update",
      options: updateInstallDialog(false),
      focused: "Cancel",
      choice: "cancel",
    },
    {
      label: "queued restart",
      options: updateInstallDialog(true),
      focused: "Keep waiting",
      choice: "cancel",
    },
  ] as const)(
    "focuses $focused for a $label confirmation",
    async ({ options, focused, choice }) => {
      resetConfirmDialogForTests();
      await using _screen = await render(<ConfirmDialogHost />);
      let confirmation: Promise<ConfirmDialogChoice> | undefined;
      await act(() => {
        confirmation = requestConfirmDialogChoice("Continue?", options);
      });

      await expect.element(page.getByRole("button", { name: focused, exact: true })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect(confirmation).resolves.toBe(choice);
    },
  );
});
