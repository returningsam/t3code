// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Launches Playwright / Chrome for screenshot capture with frame stability polling.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import type { ContainerScreenshotScreen } from "@t3tools/contracts";
import type { Browser, Locator } from "playwright-core";

export const MOCK_KEYCHAIN_FLAG = "--use-mock-keychain";
const DEFAULT_STABILITY_POLL_MS = 400;
const DEFAULT_CAPTURE_CAP_MS = 10_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

export interface DirectChromeLaunchArgsOptions {
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly userDataDir?: string | undefined;
  readonly remoteDebuggingPort?: number | undefined;
  readonly headless?: boolean | undefined;
}

/**
 * Builds CLI arguments for launching a Chrome or Chromium binary directly (Chrome for Testing,
 * `chrome-headless-shell`, or a configured `chromeExecutable`). Always includes
 * `--use-mock-keychain` so macOS Keychain never interrupts unattended captures.
 */
export function buildDirectChromeLaunchArgs(
  options: DirectChromeLaunchArgsOptions = {},
): ReadonlyArray<string> {
  const args: Array<string> = [
    MOCK_KEYCHAIN_FLAG,
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
  ];
  if (options.headless !== false) {
    args.push("--headless=new");
  }
  if (options.userDataDir !== undefined) {
    args.push(`--user-data-dir=${options.userDataDir}`);
  }
  if (options.remoteDebuggingPort !== undefined) {
    args.push(`--remote-debugging-port=${options.remoteDebuggingPort}`);
  }
  for (const extra of options.extraArgs ?? []) {
    if (!args.includes(extra)) args.push(extra);
  }
  return args;
}

export interface CapturedScreenResult {
  readonly name: string;
  readonly path: string;
  readonly stable: boolean;
  readonly unverified: boolean;
  readonly line: string;
}

export interface CaptureScreensOptions {
  readonly baseUrl: string;
  readonly outDir: string;
  readonly screens: ReadonlyArray<ContainerScreenshotScreen>;
  readonly onlyScreens?: ReadonlyArray<string> | undefined;
  readonly chromeExecutable?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly pollIntervalMs?: number | undefined;
  readonly onLine?: ((line: string) => void) | undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function findInstalledT3ChromeHeadlessShell(
  baseDir: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (!baseDir) return null;
  const root = NodePath.join(baseDir, "tools", "chrome-headless-shell");
  if (!NodeFS.existsSync(root)) return null;
  const binary = platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  try {
    for (const platformDir of NodeFS.readdirSync(root)) {
      const platformPath = NodePath.join(root, platformDir);
      if (!NodeFS.statSync(platformPath).isDirectory()) continue;
      const versions = NodeFS.readdirSync(platformPath).toSorted().toReversed();
      for (const version of versions) {
        const candidate = NodePath.join(platformPath, version, binary);
        if (NodeFS.existsSync(candidate) && NodeFS.statSync(candidate).isFile()) {
          return candidate;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function launchCaptureBrowser(
  chromeExecutable: string | undefined,
  baseDir: string | undefined,
  platform: NodeJS.Platform,
): Promise<Browser> {
  const { chromium } = loadPlaywright();
  if (chromeExecutable !== undefined) {
    return chromium.launch({
      executablePath: chromeExecutable,
      headless: true,
      args: [...buildDirectChromeLaunchArgs({ headless: false })],
    });
  }
  try {
    return await chromium.launch({ headless: true });
  } catch (defaultError) {
    const t3Shell = findInstalledT3ChromeHeadlessShell(baseDir, platform);
    if (t3Shell !== null) {
      return chromium.launch({
        executablePath: t3Shell,
        headless: true,
        args: [...buildDirectChromeLaunchArgs({ headless: false })],
      });
    }
    throw defaultError;
  }
}

export async function captureScreensWithPlaywright(
  options: CaptureScreensOptions,
): Promise<ReadonlyArray<CapturedScreenResult>> {
  const configuredScreens: ReadonlyArray<ContainerScreenshotScreen> =
    options.screens.length > 0 ? options.screens : [{ name: "home", path: "/" }];
  const filter = options.onlyScreens ? new Set(options.onlyScreens) : null;
  const selected =
    filter === null
      ? configuredScreens
      : configuredScreens.filter((screen) => filter.has(screen.name));

  if (filter !== null) {
    const known = new Set(configuredScreens.map((screen) => screen.name));
    const unknown = [...filter].filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown screen(s): ${unknown.join(", ")}. Configured screens: ${[...known].join(", ")}`,
      );
    }
  }

  NodeFS.mkdirSync(options.outDir, { recursive: true });
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_STABILITY_POLL_MS;
  const browser = await launchCaptureBrowser(
    options.chromeExecutable,
    options.baseDir,
    options.platform,
  );
  const results: Array<CapturedScreenResult> = [];

  try {
    for (const screen of selected) {
      const context = await browser.newContext({
        viewport: screen.viewport ?? DEFAULT_VIEWPORT,
        deviceScaleFactor: screen.dpr ?? 1,
        colorScheme: screen.colorScheme ?? "light",
        reducedMotion: screen.reducedMotion ?? "reduce",
      });
      try {
        const page = await context.newPage();
        const targetUrl = new URL(screen.path ?? "/", options.baseUrl).toString();
        await page.goto(targetUrl, { waitUntil: "load", timeout: 120_000 });
        await page.evaluate(`(async () => {
          if (document.fonts && document.fonts.ready) await document.fonts.ready;
          const pending = Array.from(document.images).filter(
            (img) => !img.complete && img.loading !== "lazy",
          );
          await Promise.race([
            Promise.all(
              pending.map(
                (img) =>
                  new Promise((resolve) => {
                    img.addEventListener("load", () => resolve(undefined), { once: true });
                    img.addEventListener("error", () => resolve(undefined), { once: true });
                  }),
              ),
            ),
            new Promise((resolve) => setTimeout(resolve, 5000)),
          ]);
          for (const video of document.querySelectorAll("video")) {
            video.pause();
            video.currentTime = 0;
          }
        })()`);

        if (screen.waitForSelector !== undefined) {
          await page
            .locator(screen.waitForSelector)
            .first()
            .waitFor({ state: "visible", timeout: 15_000 });
        }

        if (screen.settleMs !== undefined && screen.settleMs > 0) {
          await sleep(screen.settleMs);
        }

        const mask: Array<Locator> = (screen.maskSelectors ?? []).map((selector) =>
          page.locator(selector),
        );
        const screenshotOptions = {
          fullPage: screen.fullPage ?? false,
          ...(mask.length > 0 ? { mask } : {}),
        };

        const capMs = screen.capMs ?? DEFAULT_CAPTURE_CAP_MS;
        const deadline = Date.now() + capMs;
        let previous = await page.screenshot(screenshotOptions);
        let stable = false;

        while (Date.now() < deadline) {
          await sleep(pollIntervalMs);
          const next = await page.screenshot(screenshotOptions);
          if (next.equals(previous)) {
            stable = true;
            break;
          }
          previous = next;
        }

        const outPath = NodePath.join(options.outDir, `${screen.name}.png`);
        NodeFS.writeFileSync(outPath, previous);
        const line = `${screen.name}: ${stable ? "stable" : "UNVERIFIED (no two matching frames)"}`;
        options.onLine?.(line);
        results.push({
          name: screen.name,
          path: outPath,
          stable,
          unverified: !stable,
          line,
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  return results;
}
