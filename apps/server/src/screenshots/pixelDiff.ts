// oxlint-disable effecttsgo/node-builtin-import -- Pure-TS pixel diffing with direct local PNG I/O.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  blitRgbaImage,
  createRgbaImage,
  cropRgbaImage,
  decodePng,
  drawGuideLine,
  drawRectOutline,
  encodePng,
  resizeRgbaToWidth,
  type RgbaImage,
} from "./png.ts";

const DIFF_PAD = 40;
const DIFF_SMALL_RATIO = 0.05;
const DIFF_LARGE_RATIO = 1 / 3;
const DIFF_MANY_REGIONS = 6;
const DIFF_DILATE_RADIUS = 12;
const DIFF_MIN_REGION_AREA = 50;
export const DIFF_GUIDE_COLOR: readonly [number, number, number, number] = [0xff, 0x2d, 0x55, 0xff];
const DIFF_GUIDE_STROKE_WIDTH = 2;

export type Box = readonly [x0: number, y0: number, x1: number, y1: number];

export interface CropGuideLine {
  readonly axis: "x" | "y";
  readonly at: number;
}

export interface CropSpec {
  readonly box: Box;
  readonly outlines: ReadonlyArray<Box>;
  readonly lines: ReadonlyArray<CropGuideLine>;
  readonly label: string;
}

export interface PixelDiffOptions {
  readonly beforeDir: string;
  readonly afterDir: string;
  readonly outDir: string;
  readonly noiseDir?: string | undefined;
  readonly cropsFile?: string | undefined;
  readonly removed?: ReadonlyArray<string> | undefined;
  readonly check?: ReadonlyArray<string> | undefined;
  readonly fuzzPct?: number | undefined;
}

export interface PixelDiffScreenSummary {
  readonly stem: string;
  readonly checkOnly: boolean;
  readonly status: "new" | "removed" | "size-mismatch" | "no-change" | "changed";
  readonly diffPixels: number;
  readonly noisePixels: number | null;
  readonly noisy: boolean;
  readonly regionCount: number;
  readonly notes: ReadonlyArray<string>;
  readonly line: string;
}

export interface PixelDiffResult {
  readonly outDir: string;
  readonly rowsFile: string;
  readonly rows: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly screens: ReadonlyArray<PixelDiffScreenSummary>;
}

const DISK_HALF_WIDTHS = (() => {
  const r = DIFF_DILATE_RADIUS;
  const table = new Int32Array(r + 1);
  for (let dy = 0; dy <= r; dy += 1) {
    table[dy] = Math.floor(Math.sqrt(r * r - dy * dy));
  }
  return table;
})();

function pixelDiffers(a: Uint8Array, b: Uint8Array, offset: number, thresholdSq: number): boolean {
  const aa = a[offset + 3]!;
  const ba = b[offset + 3]!;
  if (aa === 0 && ba === 0) return false;
  const dr = (a[offset]! * aa - b[offset]! * ba) / 255;
  const dg = (a[offset + 1]! * aa - b[offset + 1]! * ba) / 255;
  const db = (a[offset + 2]! * aa - b[offset + 2]! * ba) / 255;
  const da = aa - ba;
  const rgbDistSq = dr * dr + dg * dg + db * db;
  const alphaDistSq = 3 * da * da;
  return (rgbDistSq > alphaDistSq ? rgbDistSq : alphaDistSq) > thresholdSq;
}

function fuzzThresholdSq(fuzzPct: number): number {
  const maxChannelDelta = (fuzzPct / 100) * 255;
  return 3 * maxChannelDelta * maxChannelDelta;
}

export function countDifferingPixels(a: RgbaImage, b: RgbaImage, fuzzPct = 3): number {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `Image dimensions do not match: ${a.width}x${a.height} vs ${b.width}x${b.height}.`,
    );
  }
  const thresholdSq = fuzzThresholdSq(fuzzPct);
  const len = a.data.length;
  let count = 0;
  for (let i = 0; i < len; i += 4) {
    if (pixelDiffers(a.data, b.data, i, thresholdSq)) count += 1;
  }
  return count;
}

/** Exact O(W*H) disk dilation of radius `DIFF_DILATE_RADIUS` on a binary mask. */
function dilateDisk(mask: Uint8Array, width: number, height: number): Uint8Array {
  const r = DIFF_DILATE_RADIUS;
  const cap = r + 1;
  const vdist = new Uint8Array(width * height);

  // Pass 1: exact vertical distance to nearest foreground pixel, capped at r + 1.
  for (let x = 0; x < width; x += 1) {
    let dist = cap;
    for (let y = 0; y < height; y += 1) {
      const idx = y * width + x;
      if (mask[idx] !== 0) dist = 0;
      else if (dist < cap) dist += 1;
      vdist[idx] = dist;
    }
    dist = cap;
    for (let y = height - 1; y >= 0; y -= 1) {
      const idx = y * width + x;
      if (mask[idx] !== 0) dist = 0;
      else if (dist < cap) dist += 1;
      if (dist < vdist[idx]!) vdist[idx] = dist;
    }
  }

  // Pass 2: horizontal span union per row via prefix-sum difference array.
  const dilated = new Uint8Array(width * height);
  const rowDiff = new Int32Array(width + 1);
  for (let y = 0; y < height; y += 1) {
    rowDiff.fill(0);
    const rowStart = y * width;
    let any = false;
    for (let x = 0; x < width; x += 1) {
      const dy = vdist[rowStart + x]!;
      if (dy <= r) {
        any = true;
        const hw = DISK_HALF_WIDTHS[dy]!;
        const start = x - hw > 0 ? x - hw : 0;
        const end = x + hw + 1 < width ? x + hw + 1 : width;
        rowDiff[start] = rowDiff[start]! + 1;
        rowDiff[end] = rowDiff[end]! - 1;
      }
    }
    if (!any) continue;
    let acc = 0;
    for (let x = 0; x < width; x += 1) {
      acc += rowDiff[x]!;
      if (acc > 0) dilated[rowStart + x] = 1;
    }
  }
  return dilated;
}

/** Finds 8-connected components above `DIFF_MIN_REGION_AREA` after disk dilation. */
function findDiffRegions(a: RgbaImage, b: RgbaImage, fuzzPct = 3): Array<Box> {
  const { width, height } = a;
  const thresholdSq = fuzzThresholdSq(fuzzPct);
  const mask = new Uint8Array(width * height);
  for (let p = 0, i = 0; p < mask.length; p += 1, i += 4) {
    if (pixelDiffers(a.data, b.data, i, thresholdSq)) {
      mask[p] = 1;
    }
  }

  const dilated = dilateDisk(mask, width, height);
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  const boxes: Array<Box> = [];

  for (let start = 0; start < dilated.length; start += 1) {
    if (dilated[start] === 0 || visited[start] !== 0) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let area = 0;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;

    while (head < tail) {
      const idx = queue[head++]!;
      const y = Math.floor(idx / width);
      const x = idx - y * width;
      area += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;

      const nyMin = y > 0 ? y - 1 : 0;
      const nyMax = y + 1 < height ? y + 1 : height - 1;
      const nxMin = x > 0 ? x - 1 : 0;
      const nxMax = x + 1 < width ? x + 1 : width - 1;
      for (let ny = nyMin; ny <= nyMax; ny += 1) {
        const nRow = ny * width;
        for (let nx = nxMin; nx <= nxMax; nx += 1) {
          const nIdx = nRow + nx;
          if (dilated[nIdx] !== 0 && visited[nIdx] === 0) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    if (area >= DIFF_MIN_REGION_AREA) {
      boxes.push([minX, minY, maxX + 1, maxY + 1]);
    }
  }
  return boxes;
}

/** Joins boxes whose padded crops would overlap while the join stays under `limit` px^2. */
function mergeRegions(boxes: ReadonlyArray<Box>, limit: number): Array<Box> {
  const result: Array<Box> = [...boxes];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < result.length; i += 1) {
      for (let j = i + 1; j < result.length; j += 1) {
        const a = result[i]!;
        const b = result[j]!;
        const join: Box = [
          Math.min(a[0], b[0]),
          Math.min(a[1], b[1]),
          Math.max(a[2], b[2]),
          Math.max(a[3], b[3]),
        ];
        const near =
          a[0] - 2 * DIFF_PAD < b[2] &&
          b[0] - 2 * DIFF_PAD < a[2] &&
          a[1] - 2 * DIFF_PAD < b[3] &&
          b[1] - 2 * DIFF_PAD < a[3];
        if (near && (join[2] - join[0]) * (join[3] - join[1]) <= limit) {
          result[i] = join;
          result.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return result.toSorted((left, right) => left[1] - right[1] || left[0] - right[0]);
}

function parseGeometry(text: string): Box {
  const match = /^(\d+)x(\d+)\+(\d+)\+(\d+)$/.exec(text);
  if (!match) {
    throw new Error(`t3 screenshots diff: "${text}" is not WxH+X+Y`);
  }
  const w = Number.parseInt(match[1]!, 10);
  const h = Number.parseInt(match[2]!, 10);
  const x = Number.parseInt(match[3]!, 10);
  const y = Number.parseInt(match[4]!, 10);
  if (w <= 0 || h <= 0) {
    throw new Error(`t3 screenshots diff: "${text}" must have positive width and height`);
  }
  return [x, y, x + w, y + h];
}

function parseCropsContent(contents: string): Map<string, Array<CropSpec>> {
  const crops = new Map<string, Array<CropSpec>>();
  for (const raw of contents.split(/\r?\n/)) {
    const splitIdx = raw.indexOf(" -- ");
    const line = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
    const labelText = splitIdx >= 0 ? raw.slice(splitIdx + 4).trim() : "";
    const words = line.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0 || words[0]!.startsWith("#")) continue;
    if (words.length < 2) {
      throw new Error(`t3 screenshots diff: can't read "${raw}": it needs a screen and a WxH+X+Y`);
    }
    const screen = words[0]!;
    const box = parseGeometry(words[1]!);
    const outlines: Array<Box> = [];
    const lines: Array<CropGuideLine> = [];
    for (let i = 2; i < words.length; i += 2) {
      const keyword = words[i]!;
      const value = words[i + 1] ?? "";
      if (keyword === "outline") {
        outlines.push(parseGeometry(value));
      } else if (keyword === "line" && /^[xy]=\d+$/.test(value)) {
        lines.push({
          axis: value[0] as "x" | "y",
          at: Number.parseInt(value.slice(2), 10),
        });
      } else {
        throw new Error(`t3 screenshots diff: can't read "${raw}"`);
      }
    }
    const list = crops.get(screen);
    const spec: CropSpec = { box, outlines, lines, label: labelText };
    if (list) list.push(spec);
    else crops.set(screen, [spec]);
  }
  return crops;
}

function screenLabel(stem: string): string {
  return stem
    .replaceAll("-", " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => (/^[A-Za-z]+$/.test(word) ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
}

function listPngStems(dir: string): Set<string> {
  const stems = new Set<string>();
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".png")) {
      stems.add(entry.name.slice(0, -4));
    }
  }
  return stems;
}

function readPngFile(filePath: string): RgbaImage {
  return decodePng(NodeFS.readFileSync(filePath));
}

function writePngFile(filePath: string, image: RgbaImage): void {
  NodeFS.writeFileSync(filePath, encodePng(image));
}

interface SheetPair {
  readonly before: RgbaImage | null;
  readonly after: RgbaImage | null;
  readonly width: number;
}

function composeContactSheet(pairs: ReadonlyArray<SheetPair>): RgbaImage {
  const rowImages: Array<RgbaImage> = [];
  const gapX = 8;
  const gapY = 12;
  const sepColor: readonly [number, number, number, number] = [0x88, 0x88, 0x88, 0xff];
  const bgColor: readonly [number, number, number, number] = [0xff, 0xff, 0xff, 0xff];

  for (const pair of pairs) {
    const cells = [pair.before, pair.after]
      .filter((img): img is RgbaImage => img !== null)
      .map((img) => resizeRgbaToWidth(img, pair.width));
    if (cells.length === 0) continue;
    const rowWidth = cells.reduce((sum, img) => sum + gapX + img.width, 0);
    const rowHeight = Math.max(...cells.map((img) => img.height));
    const rowImg = createRgbaImage(rowWidth, rowHeight, sepColor);
    let cursorX = 0;
    for (const cell of cells) {
      cursorX += gapX;
      blitRgbaImage(rowImg, cell, cursorX, 0);
      cursorX += cell.width;
    }
    rowImages.push(rowImg);
  }

  if (rowImages.length === 0) {
    return createRgbaImage(1, 1, bgColor);
  }

  const totalWidth = Math.max(...rowImages.map((img) => img.width));
  const totalHeight = rowImages.reduce((sum, img) => sum + gapY + img.height, 0);
  const sheet = createRgbaImage(totalWidth, totalHeight, bgColor);
  let cursorY = 0;
  for (const rowImg of rowImages) {
    cursorY += gapY;
    blitRgbaImage(sheet, rowImg, 0, cursorY);
    cursorY += rowImg.height;
  }
  return sheet;
}

function assertDirExists(label: string, dirPath: string): void {
  let isDir = false;
  try {
    isDir = NodeFS.statSync(dirPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error(`t3 screenshots diff: ${label} dir ${dirPath} doesn't exist`);
  }
}

export function runPixelDiff(options: PixelDiffOptions): PixelDiffResult {
  const fuzzPct = options.fuzzPct ?? 3;
  if (!Number.isFinite(fuzzPct) || fuzzPct < 0 || fuzzPct > 100) {
    throw new Error(`t3 screenshots diff: invalid --fuzz value "${fuzzPct}"`);
  }

  assertDirExists("before", options.beforeDir);
  assertDirExists("after", options.afterDir);
  if (options.noiseDir !== undefined) {
    assertDirExists("--noise", options.noiseDir);
  }

  NodeFS.mkdirSync(options.outDir, { recursive: true });

  const crops =
    options.cropsFile !== undefined
      ? parseCropsContent(NodeFS.readFileSync(options.cropsFile, "utf8"))
      : new Map<string, Array<CropSpec>>();
  const removedList = options.removed ?? [];
  const checkSet = new Set(options.check ?? []);

  const beforeStems = listPngStems(options.beforeDir);
  const afterStems = listPngStems(options.afterDir);

  const invalidRemoved = removedList.filter(
    (name) => !beforeStems.has(name) || afterStems.has(name),
  );
  if (invalidRemoved.length > 0) {
    throw new Error(
      `t3 screenshots diff: --removed ${invalidRemoved.join(", ")}: not a before-only screen`,
    );
  }

  const warnings: Array<string> = [];
  const lines: Array<string> = [];

  const unknownCheck = [...checkSet].filter((name) => !afterStems.has(name));
  if (unknownCheck.length > 0) {
    const msg = `--check names screens with no after shot: ${unknownCheck.join(", ")}`;
    warnings.push(msg);
    lines.push(msg);
  }

  const unusedCrops = [...crops.keys()].filter((name) => !afterStems.has(name)).toSorted();
  if (unusedCrops.length > 0) {
    const msg = `--crops names screens with no after shot: ${unusedCrops.join(", ")}`;
    warnings.push(msg);
    lines.push(msg);
  }

  const stems = [...new Set([...afterStems, ...removedList])].toSorted();
  const rows: Array<string> = [];
  const screens: Array<PixelDiffScreenSummary> = [];
  let rowIndex = 0;

  for (const stem of stems) {
    const beforePath = NodePath.join(options.beforeDir, `${stem}.png`);
    const afterPath = NodePath.join(options.afterDir, `${stem}.png`);
    const hasBefore = beforeStems.has(stem);
    const hasAfter = afterStems.has(stem);
    const checkOnly = checkSet.has(stem);
    const onlyPrefix = checkOnly ? "check only, " : "";

    const nextNumber = (): string => {
      if (checkOnly) return "check";
      rowIndex += 1;
      return String(rowIndex).padStart(2, "0");
    };

    const addRow = (text: string, beforeCell: string, afterCell: string, width: number) => {
      if (checkOnly) return;
      const fmt = (cell: string) =>
        cell === "None" || cell === "Removed" ? cell : `![${width}](./${cell})`;
      rows.push(`| ${text} | ${fmt(beforeCell)} | ${fmt(afterCell)} |`);
    };

    if (!hasBefore || !hasAfter) {
      const srcPath = hasAfter ? afterPath : beforePath;
      const img = readPngFile(srcPath);
      const fileName = `${nextNumber()}-${stem}-${hasAfter ? "after" : "before"}.png`;
      NodeFS.copyFileSync(srcPath, NodePath.join(options.outDir, fileName));
      const width = img.height > img.width ? 300 : 420;
      const beforeCell = hasAfter ? "None" : fileName;
      const afterCell = hasAfter ? fileName : "Removed";
      addRow(
        `${screenLabel(stem)}${hasAfter ? " (new)" : " (removed)"}`,
        beforeCell,
        afterCell,
        width,
      );
      const sheet = composeContactSheet([
        {
          before: hasAfter ? null : img,
          after: hasAfter ? img : null,
          width,
        },
      ]);
      writePngFile(NodePath.join(options.outDir, `sheet-${stem}.png`), sheet);
      const line = `${stem}: ${onlyPrefix}${hasAfter ? "new" : "removed"}`;
      lines.push(line);
      screens.push({
        stem,
        checkOnly,
        status: hasAfter ? "new" : "removed",
        diffPixels: 0,
        noisePixels: null,
        noisy: false,
        regionCount: 0,
        notes: [],
        line,
      });
      continue;
    }

    const beforeImg = readPngFile(beforePath);
    const afterImg = readPngFile(afterPath);
    if (beforeImg.width !== afterImg.width || beforeImg.height !== afterImg.height) {
      const line = `${stem}: ${onlyPrefix}SIZE MISMATCH (${beforeImg.width}, ${beforeImg.height}) before, (${afterImg.width}, ${afterImg.height}) after; retake one of them`;
      lines.push(line);
      screens.push({
        stem,
        checkOnly,
        status: "size-mismatch",
        diffPixels: 0,
        noisePixels: null,
        noisy: false,
        regionCount: 0,
        notes: [],
        line,
      });
      continue;
    }

    let noiseText = "";
    let noisePixels: number | null = null;
    let noisy = false;
    if (options.noiseDir !== undefined) {
      const noisePath = NodePath.join(options.noiseDir, `${stem}.png`);
      if (!NodeFS.existsSync(noisePath)) {
        noiseText = " noise=n/a (no baseline for this screen)";
      } else {
        const noiseImg = readPngFile(noisePath);
        if (noiseImg.width !== beforeImg.width || noiseImg.height !== beforeImg.height) {
          noiseText = " noise=n/a (noise baseline size mismatch)";
        } else {
          noisePixels = countDifferingPixels(beforeImg, noiseImg, fuzzPct);
          noisy = noisePixels > 0;
          noiseText = ` noise=${noisePixels}${noisy ? " NOISY: settle longer or mask it" : ""}`;
        }
      }
    }

    const diffPixels = countDifferingPixels(beforeImg, afterImg, fuzzPct);
    if (diffPixels === 0) {
      const line = `${stem}: ${onlyPrefix}no change${noiseText}`;
      lines.push(line);
      screens.push({
        stem,
        checkOnly,
        status: "no-change",
        diffPixels: 0,
        noisePixels,
        noisy,
        regionCount: 0,
        notes: [],
        line,
      });
      continue;
    }

    const W = beforeImg.width;
    const H = beforeImg.height;
    const fullNumber = nextNumber();
    const width = H > W ? 300 : 420;
    const beforeFullName = `${fullNumber}-${stem}-before.png`;
    const afterFullName = `${fullNumber}-${stem}-after.png`;
    NodeFS.copyFileSync(beforePath, NodePath.join(options.outDir, beforeFullName));
    NodeFS.copyFileSync(afterPath, NodePath.join(options.outDir, afterFullName));
    addRow(screenLabel(stem), beforeFullName, afterFullName, width);

    const sheetPairs: Array<SheetPair> = [{ before: beforeImg, after: afterImg, width }];
    const notes: Array<string> = [];
    const found = mergeRegions(
      findDiffRegions(beforeImg, afterImg, fuzzPct),
      DIFF_LARGE_RATIO * W * H,
    );

    let chosen: ReadonlyArray<CropSpec>;
    const customCrops = crops.get(stem);
    if (customCrops !== undefined) {
      chosen = customCrops;
    } else if (found.length > DIFF_MANY_REGIONS) {
      chosen = [];
      notes.push(
        `${found.length} regions, likely a layout shift: no close-ups, give them with --crops`,
      );
    } else {
      chosen = found.map(([x0, y0, x1, y1]) => {
        const box: Box = [
          Math.max(0, x0 - DIFF_PAD),
          Math.max(0, y0 - DIFF_PAD),
          Math.min(W, x1 + DIFF_PAD),
          Math.min(H, y1 + DIFF_PAD),
        ];
        const small = (x1 - x0) * (y1 - y0) < DIFF_SMALL_RATIO * W * H;
        return {
          box,
          outlines: small ? [[x0, y0, x1, y1] as Box] : [],
          lines: [],
          label: "",
        };
      });
    }

    for (let index = 0; index < chosen.length; index += 1) {
      const k = index + 1;
      const crop = chosen[index]!;
      const [cx, cy, cx1, cy1] = crop.box;
      const cw = Math.min(W, cx1) - cx;
      const ch = Math.min(H, cy1) - cy;
      if (cx < 0 || cy < 0 || cw <= 0 || ch <= 0) {
        throw new Error(
          `t3 screenshots diff: a --crops box for ${stem} lies outside its ${W}x${H} frame`,
        );
      }
      if (cw * ch > DIFF_LARGE_RATIO * W * H) {
        const pct = Math.round((cw * ch * 100) / (W * H));
        notes.push(`close-up ${k} covers ${pct}% of the frame: two changes or noise?`);
      }

      const cropAndAnnotate = (src: RgbaImage): RgbaImage => {
        const cropped = cropRgbaImage(src, cx, cy, cw, ch);
        for (const [ox0, oy0, ox1, oy1] of crop.outlines) {
          drawRectOutline(
            cropped,
            ox0 - cx,
            oy0 - cy,
            ox1 - cx - 1,
            oy1 - cy - 1,
            DIFF_GUIDE_COLOR,
            DIFF_GUIDE_STROKE_WIDTH,
          );
        }
        for (const guide of crop.lines) {
          drawGuideLine(
            cropped,
            guide.axis,
            guide.axis === "x" ? guide.at - cx : guide.at - cy,
            DIFF_GUIDE_COLOR,
            DIFF_GUIDE_STROKE_WIDTH,
          );
        }
        return cropped;
      };

      const slug = `${nextNumber()}-${stem}-${k}`;
      const beforeCropImg = cropAndAnnotate(beforeImg);
      const afterCropImg = cropAndAnnotate(afterImg);
      const beforeCropName = `${slug}-before-close.png`;
      const afterCropName = `${slug}-after-close.png`;
      writePngFile(NodePath.join(options.outDir, beforeCropName), beforeCropImg);
      writePngFile(NodePath.join(options.outDir, afterCropName), afterCropImg);

      const closeWidth = Math.min(cw, 440);
      const text =
        crop.label ||
        `${screenLabel(stem)}, close-up ${k}${crop.outlines.length > 0 ? " (outlined)" : ""}`;
      addRow(text, beforeCropName, afterCropName, closeWidth);
      sheetPairs.push({ before: beforeCropImg, after: afterCropImg, width: closeWidth });
      notes.push(`close-up ${k} ${cw}x${ch}+${cx}+${cy}`);
    }

    if (customCrops === undefined) {
      for (const [x0, y0, x1, y1] of found.slice(0, 12)) {
        notes.push(`region ${x1 - x0}x${y1 - y0}+${x0}+${y0}`);
      }
    }

    writePngFile(
      NodePath.join(options.outDir, `sheet-${stem}.png`),
      composeContactSheet(sheetPairs),
    );
    const suffix = notes.length > 0 ? `; ${notes.join("; ")}` : "";
    const line = `${stem}: ${onlyPrefix}${diffPixels} px changed${noiseText}${suffix}`;
    lines.push(line);
    screens.push({
      stem,
      checkOnly,
      status: "changed",
      diffPixels,
      noisePixels,
      noisy,
      regionCount: found.length,
      notes,
      line,
    });
  }

  const removedSet = new Set(removedList);
  const leftOut = [...beforeStems]
    .filter((name) => !afterStems.has(name) && !removedSet.has(name))
    .toSorted();
  if (leftOut.length > 0) {
    lines.push(
      `${leftOut.length} before-only screens left out (not retaken): ${leftOut.join(", ")}`,
    );
  }

  const rowsFile = NodePath.join(options.outDir, "rows.md");
  const rowsBody = `| Screen | Before | After |\n|---|---|---|\n${rows.join("\n")}${rows.length > 0 ? "\n" : ""}`;
  NodeFS.writeFileSync(rowsFile, rowsBody, "utf8");
  lines.push(`${rows.length} rows in ${rowsFile}; check sheet-*.png`);

  return {
    outDir: options.outDir,
    rowsFile,
    rows,
    lines,
    warnings,
    screens,
  };
}
