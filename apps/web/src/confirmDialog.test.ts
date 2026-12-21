import { mSource } from "gt-react";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { resolveConfirmDialogCopy } from "./components/ConfirmDialogHost";
import {
  confirmDialogsFor,
  requestConfirmDialog,
  requestConfirmDialogChoice,
  resetConfirmDialogForTests,
} from "./confirmDialog";

const main = confirmDialogsFor(globalThis.window);

function requireConfirmation<T>(confirmation: Promise<T> | undefined): Promise<T> {
  if (!confirmation) {
    throw new Error("Expected a registered confirmation host.");
  }
  return confirmation;
}

describe("confirm dialog coordinator", () => {
  beforeEach(() => {
    resetConfirmDialogForTests();
  });

  it("serializes concurrent confirmations", async () => {
    const unregister = main.subscribe(() => {});
    const labels = { confirm: "Restart now", cancel: "Cancel", alternative: "Restart when idle" };
    const first = requireConfirmation(
      requestConfirmDialog("Delete the project?", { initialFocus: "confirm" }),
    );
    const second = requireConfirmation(requestConfirmDialogChoice("Restart T3 Code?", { labels }));

    const firstQuestion = main.read();
    main.respond(firstQuestion, "cancel");
    await expect(first).resolves.toBe(false);
    expect(main.read()).toEqual({
      status: "closing",
      message: "Delete the project?",
      variant: "default",
      initialFocus: "confirm",
    });

    main.completeClose(main.read());
    main.respond(firstQuestion, "confirm");
    expect(main.read()).toEqual({
      status: "confirming",
      message: "Restart T3 Code?",
      variant: "default",
      labels,
    });

    main.respond(main.read(), "alternative");
    await expect(second).resolves.toBe("alternative");
    main.completeClose(main.read());
    expect(main.read()).toEqual({ status: "idle" });
    unregister();
  });

  it("cancels every unanswered request in a closed window and leaves main alone", async () => {
    const view = {} as Window;
    const popout = confirmDialogsFor(view);
    const closeMain = main.subscribe(() => {});
    const closePopout = popout.subscribe(() => {});
    const keep = requireConfirmation(requestConfirmDialog("Continue?"));
    const first = requireConfirmation(requestConfirmDialog("Close terminal?", undefined, view));
    const second = requireConfirmation(requestConfirmDialog("Delete worktree?", undefined, view));
    closePopout();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(main.read()).toMatchObject({ status: "confirming", message: "Continue?" });
    main.respond(main.read(), "confirm");
    await expect(keep).resolves.toBe(true);
    closeMain();
  });
});

describe("resolveConfirmDialogCopy", () => {
  it("does not split mid-URL on query-string question marks", () => {
    expect(resolveConfirmDialogCopy("Open https://example.com?foo=bar", mSource)).toEqual({
      title: "Confirm action",
      description: "Open https://example.com?foo=bar",
    });

    expect(
      resolveConfirmDialogCopy(
        "Open https://example.com?foo=bar? This opens in your browser.",
        mSource,
      ),
    ).toEqual({
      title: "Open https://example.com?foo=bar?",
      description: "This opens in your browser.",
    });

    expect(resolveConfirmDialogCopy("削除しますか？この操作は取り消せません。", mSource)).toEqual({
      title: "削除しますか？",
      description: "この操作は取り消せません。",
    });
  });
});
