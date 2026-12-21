// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs, node:os, and node:path for temporary PR attach fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ATTACH_BATCH_SIZE,
  attachScreenshotsToPr,
  isGhVersionSupported,
  parseGhVersion,
  type GhRunner,
} from "./attach.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const PR_URL = "https://github.com/pingdotgg/t3code/pull/999";

describe("gh version check", () => {
  it("accepts gh >= 2.99.0 and rejects older versions", () => {
    expect(parseGhVersion("gh version 2.99.0 (2026-01-01)\n")).toEqual([2, 99, 0]);
    expect(isGhVersionSupported([2, 99, 0])).toBe(true);
    expect(isGhVersionSupported([2, 106, 1])).toBe(true);
    expect(isGhVersionSupported([3, 0, 0])).toBe(true);
    expect(isGhVersionSupported([2, 98, 9])).toBe(false);
    expect(isGhVersionSupported([1, 99, 9])).toBe(false);
  });
});

describe("attachScreenshotsToPr", () => {
  it("fails when gh is older than 2.99.0 without touching the PR", () => {
    const dir = makeTempDir("t3-shots-attach-old-gh-");
    NodeFS.writeFileSync(NodePath.join(dir, "body.md"), "![420](./01-home.png)\n");
    NodeFS.writeFileSync(NodePath.join(dir, "01-home.png"), "png");

    const calls: Array<ReadonlyArray<string>> = [];
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[0] === "--version") {
        return { code: 0, stdout: "gh version 2.98.4 (2025-12-01)\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    expect(() => attachScreenshotsToPr({ prUrl: PR_URL, dir, gh })).toThrow(/2\.99\.0 or later/);
    expect(calls).toEqual([["--version"]]);
  });

  it("rejects path traversal and external image paths", () => {
    const gh: GhRunner = (args) =>
      args[0] === "--version"
        ? { code: 0, stdout: "gh version 2.106.0\n", stderr: "" }
        : { code: 0, stdout: "", stderr: "" };

    for (const badRef of [
      "![420](../outside.png)",
      "![420](./nested/a.png)",
      "![420](./../x.png)",
    ]) {
      const dir = makeTempDir("t3-shots-attach-trav-");
      NodeFS.writeFileSync(NodePath.join(dir, "body.md"), `${badRef}\n`);
      expect(() => attachScreenshotsToPr({ prUrl: PR_URL, dir, gh })).toThrow(/outside its folder/);
    }
  });

  it("uploads in batches of 50 and rewrites markdown images to img tags", () => {
    const dir = makeTempDir("t3-shots-attach-batch-");
    const totalImages = ATTACH_BATCH_SIZE + 5;
    const rows: Array<string> = ["### Screenshots", "", "| Screen | Image |", "|---|---|"];
    for (let i = 1; i <= totalImages; i += 1) {
      const name = `${String(i).padStart(2, "0")}-screen.png`;
      NodeFS.writeFileSync(NodePath.join(dir, name), "fake-png");
      rows.push(`| Screen ${i} | ![420](./${name}) |`);
    }
    NodeFS.writeFileSync(NodePath.join(dir, "body.md"), `Original PR body\n\n${rows.join("\n")}\n`);

    let currentPrBody = "Original PR body\n";
    const batchSizes: Array<number> = [];

    const gh: GhRunner = (args) => {
      if (args[0] === "--version") {
        return { code: 0, stdout: "gh version 2.106.0\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: currentPrBody, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "edit") {
        const bodyIdx = args.indexOf("--body-file");
        let nextBody = NodeFS.readFileSync(args[bodyIdx + 1]!, "utf8");
        const attachedFiles: Array<string> = [];
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === "--attach") {
            attachedFiles.push(NodePath.basename(args[i + 1]!));
          }
        }
        if (attachedFiles.length > 0) {
          batchSizes.push(attachedFiles.length);
          for (const file of attachedFiles) {
            nextBody = nextBody.replaceAll(
              `(./${file})`,
              `(https://github.com/user-attachments/assets/${file.replace(".png", "")})`,
            );
          }
        }
        currentPrBody = nextBody;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };

    const result = attachScreenshotsToPr({ prUrl: PR_URL, dir, gh });
    expect(batchSizes).toEqual([50, 5]);
    expect(result.imageCount).toBe(totalImages);
    expect(result.dropped).toEqual([]);
    expect(NodeFS.readFileSync(result.backupFile, "utf8")).toBe("Original PR body\n");
    expect(currentPrBody).toContain(
      '<img src="https://github.com/user-attachments/assets/01-screen" width="420">',
    );
    expect(currentPrBody).not.toContain("](./");
  });

  it("retries a failed file once and drops its row when it still fails", () => {
    const dir = makeTempDir("t3-shots-attach-retry-");
    NodeFS.writeFileSync(NodePath.join(dir, "01-good.png"), "png");
    NodeFS.writeFileSync(NodePath.join(dir, "02-bad.png"), "png");
    NodeFS.writeFileSync(
      NodePath.join(dir, "body.md"),
      [
        "Before",
        "### Screenshots",
        "| Good | ![420](./01-good.png) |",
        "| Bad | ![420](./02-bad.png) |",
      ].join("\n"),
    );

    let currentPrBody = "Before\n";
    let badAttempts = 0;

    const gh: GhRunner = (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "gh version 2.99.0\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: currentPrBody, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "edit") {
        const bodyIdx = args.indexOf("--body-file");
        let nextBody = NodeFS.readFileSync(args[bodyIdx + 1]!, "utf8");
        const attached: Array<string> = [];
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === "--attach") attached.push(NodePath.basename(args[i + 1]!));
        }
        for (const file of attached) {
          if (file === "02-bad.png") {
            badAttempts += 1;
            currentPrBody = nextBody;
            return { code: 1, stdout: "", stderr: "upload failed for 02-bad.png" };
          }
          nextBody = nextBody.replaceAll(
            `(./${file})`,
            `(https://github.com/user-attachments/assets/${file.replace(".png", "")})`,
          );
        }
        currentPrBody = nextBody;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };

    const result = attachScreenshotsToPr({ prUrl: PR_URL, dir, gh });
    expect(badAttempts).toBe(2);
    expect(result.imageCount).toBe(1);
    expect(result.dropped).toEqual(["02-bad.png"]);
    expect(currentPrBody).toContain(
      '<img src="https://github.com/user-attachments/assets/01-good" width="420">',
    );
    expect(currentPrBody).not.toContain("02-bad.png");
  });

  it("restores body.before.md on fatal failure", () => {
    const dir = makeTempDir("t3-shots-attach-restore-");
    NodeFS.writeFileSync(NodePath.join(dir, "01-fail.png"), "png");
    NodeFS.writeFileSync(
      NodePath.join(dir, "body.md"),
      "Original PR body to preserve\n\n### Screenshots\n\n| Fail | ![420](./01-fail.png) |\n",
    );

    let currentPrBody = "Original PR body to preserve\n";
    let restoredFromBackup = false;

    const gh: GhRunner = (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "gh version 2.99.0\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: currentPrBody, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "edit") {
        const bodyIdx = args.indexOf("--body-file");
        const bodyFile = args[bodyIdx + 1]!;
        if (bodyFile.endsWith("body.before.md")) {
          currentPrBody = NodeFS.readFileSync(bodyFile, "utf8");
          restoredFromBackup = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "network error" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };

    expect(() => attachScreenshotsToPr({ prUrl: PR_URL, dir, gh })).toThrow(
      /the PR body is back as it was/,
    );
    expect(restoredFromBackup).toBe(true);
    expect(currentPrBody).toBe("Original PR body to preserve\n");
  });

  it("preserves ordinary relative Markdown links, rejects symlinked images, and restores on unexpected errors", () => {
    const dir = makeTempDir("t3-shots-attach-safety-");
    NodeFS.writeFileSync(NodePath.join(dir, "01-home.png"), "png");
    NodeFS.writeFileSync(
      NodePath.join(dir, "body.md"),
      [
        "See [cli docs](./docs/cli.md) and [parent](../README.md).",
        "### Screenshots",
        "| Home | ![420](./01-home.png) |",
      ].join("\n"),
    );

    let currentPrBody = "See [cli docs](./docs/cli.md) and [parent](../README.md).\n";
    const okGh: GhRunner = (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "gh version 2.106.0\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: currentPrBody, stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "edit") {
        const bodyIdx = args.indexOf("--body-file");
        let nextBody = NodeFS.readFileSync(args[bodyIdx + 1]!, "utf8");
        if (args.includes("--attach")) {
          nextBody = nextBody.replaceAll(
            "(./01-home.png)",
            "(https://github.com/user-attachments/assets/01-home)",
          );
        }
        currentPrBody = nextBody;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };

    const result = attachScreenshotsToPr({ prUrl: PR_URL, dir, gh: okGh });
    expect(result.imageCount).toBe(1);
    expect(currentPrBody).toContain("[cli docs](./docs/cli.md)");
    expect(currentPrBody).toContain("[parent](../README.md)");

    // Symlinked local image must be rejected.
    const symlinkDir = makeTempDir("t3-shots-attach-symlink-");
    const secretFile = NodePath.join(dir, "secret.txt");
    NodeFS.writeFileSync(secretFile, "secret");
    NodeFS.symlinkSync(secretFile, NodePath.join(symlinkDir, "01-leak.png"));
    NodeFS.writeFileSync(
      NodePath.join(symlinkDir, "body.md"),
      "| Leak | ![420](./01-leak.png) |\n",
    );
    expect(() => attachScreenshotsToPr({ prUrl: PR_URL, dir: symlinkDir, gh: okGh })).toThrow(
      /not in/,
    );

    // Unexpected thrown error after backup must restore body.before.md.
    const throwDir = makeTempDir("t3-shots-attach-throw-");
    NodeFS.writeFileSync(NodePath.join(throwDir, "01-home.png"), "png");
    NodeFS.writeFileSync(
      NodePath.join(throwDir, "body.md"),
      "Original body before crash\n### Screenshots\n| Home | ![420](./01-home.png) |\n",
    );
    let restored = false;
    let editCalls = 0;
    const throwingGh: GhRunner = (args) => {
      if (args[0] === "--version") return { code: 0, stdout: "gh version 2.106.0\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: "Original body before crash\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "edit") {
        const bodyIdx = args.indexOf("--body-file");
        if (args[bodyIdx + 1]?.endsWith("body.before.md")) {
          restored = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        editCalls += 1;
        if (editCalls === 1) throw new Error("disk exploded");
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    expect(() => attachScreenshotsToPr({ prUrl: PR_URL, dir: throwDir, gh: throwingGh })).toThrow(
      /unexpected error \(disk exploded\); the PR body is back as it was/,
    );
    expect(restored).toBe(true);
  });

  it("refuses to overwrite PR body edits made after body.md was written", () => {
    const dir = makeTempDir("t3-shots-attach-stale-");
    NodeFS.writeFileSync(NodePath.join(dir, "01-home.png"), "png");
    NodeFS.writeFileSync(
      NodePath.join(dir, "body.md"),
      "Fixes the header.\n\n### Screenshots\n\n| Home | ![420](./01-home.png) |\n\nCloses #1\n",
    );
    const calls: Array<ReadonlyArray<string>> = [];
    const gh: GhRunner = (args) => {
      calls.push(args);
      if (args[0] === "--version") return { code: 0, stdout: "gh version 2.106.0\n", stderr: "" };
      return {
        code: 0,
        stdout: "Fixes the header and the footer.\n\n### Screenshots\n\nold table\n\nCloses #1\n",
        stderr: "",
      };
    };
    expect(() => attachScreenshotsToPr({ prUrl: PR_URL, dir, gh })).toThrow(
      /changed outside its ### Screenshots section/,
    );
    expect(calls.some((args) => args[1] === "edit")).toBe(false);
  });
});
