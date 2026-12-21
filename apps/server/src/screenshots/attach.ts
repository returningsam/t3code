// oxlint-disable effecttsgo/node-builtin-import -- Spawns gh CLI and manages local PR body backup files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const LOCAL_IMAGE_PATTERN = /!\[[^\]]*\]\(\.\/([^)\s/]+\.png)\)/g;
const LOCAL_IMAGE_TEST_PATTERN = /!\[[^\]]*\]\(\.\/([^)\s/]+\.png)\)/;
const EXTERNAL_RELATIVE_IMAGE_PATTERN = /!\[[^\]]*\]\(\.{1,2}\/[^)\s]*\//;
const PARENT_RELATIVE_IMAGE_PATTERN = /!\[[^\]]*\]\(\.\.\/[^)\s]*/;
const UPLOADED_IMAGE_PATTERN =
  /!\[(\d+)\]\((https:\/\/github\.com\/user-attachments\/assets\/[^)\s]+)\)/g;
const UPLOADED_IMAGE_TEST_PATTERN =
  /!\[(\d+)\]\((https:\/\/github\.com\/user-attachments\/assets\/[^)\s]+)\)/;
const REMAINING_MARKDOWN_WIDTH_IMAGE = /!\[\d+\]\(/;
const MIN_GH_VERSION: readonly [number, number, number] = [2, 99, 0];
export const ATTACH_BATCH_SIZE = 50;

export interface GhCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GhRunner = (args: ReadonlyArray<string>) => GhCommandResult;

export interface AttachScreenshotsOptions {
  readonly prUrl: string;
  readonly dir: string;
  readonly gh?: GhRunner | undefined;
  readonly onStderr?: ((line: string) => void) | undefined;
}

export interface AttachScreenshotsResult {
  readonly prUrl: string;
  readonly imageCount: number;
  readonly dropped: ReadonlyArray<string>;
  readonly outFile: string;
  readonly backupFile: string;
  readonly lines: ReadonlyArray<string>;
}

const defaultGhRunner: GhRunner = (args) => {
  const result = NodeChildProcess.spawnSync("gh", [...args], {
    encoding: "utf8",
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
  if (result.error) {
    return { code: 127, stdout: "", stderr: result.error.message };
  }
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

export function parseGhVersion(output: string): readonly [number, number, number] | null {
  const match = /\bgh version (\d+)\.(\d+)\.(\d+)/i.exec(output);
  if (!match) return null;
  return [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
  ];
}

export function isGhVersionSupported(version: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i]! > MIN_GH_VERSION[i]!) return true;
    if (version[i]! < MIN_GH_VERSION[i]!) return false;
  }
  return true;
}

function findLocalImages(body: string): Array<string> {
  const seen = new Set<string>();
  const ordered: Array<string> = [];
  LOCAL_IMAGE_PATTERN.lastIndex = 0;
  for (const match of body.matchAll(LOCAL_IMAGE_PATTERN)) {
    const file = match[1]!;
    if (!seen.has(file)) {
      seen.add(file);
      ordered.push(file);
    }
  }
  return ordered;
}

function countUploadedImages(body: string): number {
  let count = 0;
  UPLOADED_IMAGE_PATTERN.lastIndex = 0;
  for (const _ of body.matchAll(UPLOADED_IMAGE_PATTERN)) {
    count += 1;
  }
  return count;
}

function hasLocalImage(text: string): boolean {
  return LOCAL_IMAGE_TEST_PATTERN.test(text);
}

function hasUploadedImage(text: string): boolean {
  return UPLOADED_IMAGE_TEST_PATTERN.test(text);
}

/** The body without its `### Screenshots` section or blank lines, to spot edits made since body.md. */
function bodyOutsideScreenshots(body: string): string {
  const kept: Array<string> = [];
  let inSection = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^###\s+Screenshots\s*$/.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection && (/^#{1,6}\s/.test(line) || /^(Closes|Refs|Fixes|Resolves)\b/i.test(line))) {
      inSection = false;
    }
    if (!inSection && line.trim().length > 0) kept.push(line.trimEnd());
  }
  return kept.join("\n");
}

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function attachScreenshotsToPr(options: AttachScreenshotsOptions): AttachScreenshotsResult {
  const gh = options.gh ?? defaultGhRunner;
  const folder = NodePath.resolve(options.dir);
  const bodyFile = NodePath.join(folder, "body.md");
  const outFile = NodePath.join(folder, "body.out.md");
  const backupFile = NodePath.join(folder, "body.before.md");

  const versionResult = gh(["--version"]);
  if (versionResult.code !== 0) {
    throw new Error(
      `t3 screenshots attach: gh CLI is required (2.99.0 or later): ${versionResult.stderr.trim() || "gh not found"}`,
    );
  }
  const version = parseGhVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
  if (version === null || !isGhVersionSupported(version)) {
    throw new Error(
      `t3 screenshots attach: gh 2.99.0 or later is required for attachments (found ${version ? version.join(".") : "unknown"}).`,
    );
  }

  if (!isRegularFile(bodyFile)) {
    throw new Error(`t3 screenshots attach: no ${bodyFile}`);
  }

  let body = NodeFS.readFileSync(bodyFile, "utf8");
  if (EXTERNAL_RELATIVE_IMAGE_PATTERN.test(body) || PARENT_RELATIVE_IMAGE_PATTERN.test(body)) {
    throw new Error(
      "t3 screenshots attach: body.md names an image outside its folder; only ./<name>.png is uploaded",
    );
  }

  const localImages = findLocalImages(body);
  const missing: Array<string> = [];
  for (const name of localImages) {
    const resolved = NodePath.resolve(folder, name);
    if (NodePath.dirname(resolved) !== folder) {
      throw new Error(
        "t3 screenshots attach: body.md names an image outside its folder; only ./<name>.png is uploaded",
      );
    }
    if (!isRegularFile(resolved)) {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `t3 screenshots attach: body.md names files that are not in ${folder}: ${missing.join(", ")}`,
    );
  }

  const original = gh(["pr", "view", options.prUrl, "--json", "body", "-q", ".body"]);
  if (original.code !== 0) {
    throw new Error(
      `t3 screenshots attach: could not read ${options.prUrl}: ${original.stderr.trim()}`,
    );
  }
  NodeFS.writeFileSync(backupFile, original.stdout, "utf8");
  if (bodyOutsideScreenshots(original.stdout) !== bodyOutsideScreenshots(body)) {
    throw new Error(
      `t3 screenshots attach: the PR body changed outside its ### Screenshots section since ${bodyFile} was written. Write it again from the current body; nothing was uploaded.`,
    );
  }

  let giveUpError: Error | null = null;
  const giveUp = (message: string): never => {
    const restored = gh(["pr", "edit", options.prUrl, "--body-file", backupFile]).code === 0;
    const state = restored
      ? "the PR body is back as it was"
      : `the PR body may be half-done; its old text is in ${backupFile}`;
    const err = new Error(
      `t3 screenshots attach: ${message}; ${state}. Uploaded files stay uploaded, so rerun only once the cause is fixed.`,
    );
    giveUpError = err;
    throw err;
  };

  try {
    const tries = new Map<string, number>();
    let idle = 0;

    while (true) {
      const pending = findLocalImages(body).filter((file) => (tries.get(file) ?? 0) < 2);
      if (pending.length === 0) break;

      const batch = pending.slice(0, ATTACH_BATCH_SIZE);
      NodeFS.writeFileSync(outFile, body, "utf8");
      const attachArgs = batch.flatMap((file) => ["--attach", NodePath.join(folder, file)]);
      const editResult = gh(["pr", "edit", options.prUrl, "--body-file", outFile, ...attachArgs]);
      if (editResult.code !== 0 && editResult.stderr.trim().length > 0) {
        options.onStderr?.(editResult.stderr.trim());
      }

      const readBack = gh(["pr", "view", options.prUrl, "--json", "body", "-q", ".body"]);
      if (readBack.code !== 0 || readBack.stdout.trim().length === 0) {
        giveUp(`could not read the PR body back (${readBack.stderr.trim()})`);
      }

      const beforeCount = countUploadedImages(body);
      if (hasLocalImage(readBack.stdout) || hasUploadedImage(readBack.stdout)) {
        body = readBack.stdout;
      }

      const remaining = new Set(findLocalImages(body));
      const firstFailed = batch.find((file) => remaining.has(file));
      if (firstFailed !== undefined) {
        tries.set(firstFailed, (tries.get(firstFailed) ?? 0) + 1);
      }

      idle = countUploadedImages(body) === beforeCount ? idle + 1 : 0;
      if (idle === 2 && !hasUploadedImage(body)) {
        giveUp("two gh calls in a row uploaded nothing");
      }
    }

    if (!hasUploadedImage(body)) {
      giveUp("nothing uploaded");
    }

    const dropped = findLocalImages(body).toSorted();
    if (dropped.length > 0) {
      body = `${body
        .split(/\r?\n/)
        .filter((line) => !hasLocalImage(line))
        .join("\n")}\n`;
    }

    body = body.replace(UPLOADED_IMAGE_PATTERN, '<img src="$2" width="$1">');
    if (REMAINING_MARKDOWN_WIDTH_IMAGE.test(body)) {
      giveUp("a markdown image is left that is not an attachment");
    }

    NodeFS.writeFileSync(outFile, body, "utf8");
    const finalEdit = gh(["pr", "edit", options.prUrl, "--body-file", outFile]);
    if (finalEdit.code !== 0) {
      giveUp(`the last gh pr edit failed (${finalEdit.stderr.trim()})`);
    }

    const imageCount = [...body.matchAll(/<img src=/g)].length;
    const lines = [`${imageCount} images in the body of ${options.prUrl}`];
    if (dropped.length > 0) {
      lines.push(`dropped the rows for ${dropped.join(", ")}: they did not upload`);
    }

    return {
      prUrl: options.prUrl,
      imageCount,
      dropped,
      outFile,
      backupFile,
      lines,
    };
  } catch (error) {
    if (error === giveUpError) throw error;
    const detail =
      error instanceof Error && error.message.length > 0 ? error.message : String(error);
    return giveUp(`unexpected error (${detail})`);
  }
}
