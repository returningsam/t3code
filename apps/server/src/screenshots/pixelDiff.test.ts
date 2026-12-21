// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs, node:os, node:path, and node:zlib for synthetic PNG fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { countDifferingPixels, DIFF_GUIDE_COLOR, runPixelDiff } from "./pixelDiff.ts";
import {
  crc32,
  createRgbaImage,
  decodePng,
  drawRectOutline,
  encodePng,
  type PngFilterType,
  type RgbaImage,
} from "./png.ts";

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

function fillRect(
  img: RgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
  rgba: readonly [number, number, number, number],
): void {
  for (let py = y; py < y + h; py += 1) {
    for (let px = x; px < x + w; px += 1) {
      const idx = (py * img.width + px) * 4;
      img.data[idx] = rgba[0];
      img.data[idx + 1] = rgba[1];
      img.data[idx + 2] = rgba[2];
      img.data[idx + 3] = rgba[3];
    }
  }
}

function writePng(filePath: string, img: RgbaImage): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, encodePng(img));
}

function hasPixelColor(img: RgbaImage, rgba: readonly [number, number, number, number]): boolean {
  for (let i = 0; i < img.data.length; i += 4) {
    if (
      img.data[i] === rgba[0] &&
      img.data[i + 1] === rgba[1] &&
      img.data[i + 2] === rgba[2] &&
      img.data[i + 3] === rgba[3]
    ) {
      return true;
    }
  }
  return false;
}

function makeRawChunk(type: string, data: Uint8Array): Uint8Array {
  const buf = new Uint8Array(12 + data.length);
  const view = new DataView(buf.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) buf[4 + i] = type.charCodeAt(i);
  buf.set(data, 8);
  view.setUint32(8 + data.length, crc32(buf.subarray(4, 8 + data.length)), false);
  return buf;
}

function buildCustomPng(input: {
  readonly width: number;
  readonly height: number;
  readonly colorType: 0 | 2 | 3 | 4 | 6;
  readonly rawScanlines: Uint8Array;
  readonly palette?: Uint8Array;
  readonly trns?: Uint8Array;
}): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, input.width, false);
  ihdrView.setUint32(4, input.height, false);
  ihdr[8] = 8;
  ihdr[9] = input.colorType;
  const chunks: Array<Uint8Array> = [sig, makeRawChunk("IHDR", ihdr)];
  if (input.palette) chunks.push(makeRawChunk("PLTE", input.palette));
  if (input.trns) chunks.push(makeRawChunk("tRNS", input.trns));
  chunks.push(makeRawChunk("IDAT", NodeZlib.deflateSync(input.rawScanlines)));
  chunks.push(makeRawChunk("IEND", new Uint8Array(0)));
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

describe("pure TS PNG codec", () => {
  it("round-trips RGBA images across all 5 PNG scanline filter types", () => {
    const img = createRgbaImage(17, 13, [20, 40, 60, 255]);
    for (let y = 0; y < img.height; y += 1) {
      for (let x = 0; x < img.width; x += 1) {
        const idx = (y * img.width + x) * 4;
        img.data[idx] = (x * 15 + y * 7) & 0xff;
        img.data[idx + 1] = (x * 3 + y * 19) & 0xff;
        img.data[idx + 2] = (x * 29 - y * 11) & 0xff;
        img.data[idx + 3] = x % 3 === 0 ? 128 : 255;
      }
    }

    for (const filter of [0, 1, 2, 3, 4, "auto"] as ReadonlyArray<PngFilterType | "auto">) {
      const encoded = encodePng(img, { filter });
      const decoded = decodePng(encoded);
      expect(decoded.width).toBe(img.width);
      expect(decoded.height).toBe(img.height);
      expect(Buffer.from(decoded.data).equals(Buffer.from(img.data))).toBe(true);
    }
  });

  it("decodes 8-bit RGB, Grayscale, Grayscale+Alpha, and Palette PNGs", () => {
    // RGB (colorType 2): 2x1 pixels
    const rgbPng = buildCustomPng({
      width: 2,
      height: 1,
      colorType: 2,
      rawScanlines: new Uint8Array([0, 10, 20, 30, 40, 50, 60]),
    });
    expect([...decodePng(rgbPng).data]).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);

    // Grayscale (colorType 0): 2x1 pixels
    const grayPng = buildCustomPng({
      width: 2,
      height: 1,
      colorType: 0,
      rawScanlines: new Uint8Array([0, 77, 200]),
    });
    expect([...decodePng(grayPng).data]).toEqual([77, 77, 77, 255, 200, 200, 200, 255]);

    // Grayscale + Alpha (colorType 4): 2x1 pixels
    const grayAlphaPng = buildCustomPng({
      width: 2,
      height: 1,
      colorType: 4,
      rawScanlines: new Uint8Array([0, 55, 128, 99, 255]),
    });
    expect([...decodePng(grayAlphaPng).data]).toEqual([55, 55, 55, 128, 99, 99, 99, 255]);

    // Palette (colorType 3) with tRNS: 2x1 pixels
    const palettePng = buildCustomPng({
      width: 2,
      height: 1,
      colorType: 3,
      palette: new Uint8Array([255, 0, 0, 0, 255, 0]),
      trns: new Uint8Array([100, 255]),
      rawScanlines: new Uint8Array([0, 0, 1]),
    });
    expect([...decodePng(palettePng).data]).toEqual([255, 0, 0, 100, 0, 255, 0, 255]);
  });

  it("rejects corrupted CRC checksums", () => {
    const encoded = encodePng(createRgbaImage(4, 4, [1, 2, 3, 255]));
    encoded[encoded.length - 1] = encoded[encoded.length - 1]! ^ 0xff;
    expect(() => decodePng(encoded)).toThrow(/CRC mismatch/);
  });
});

describe("pixelDiff engine", () => {
  it("reports identical pairs as no change and honors fuzz tolerance", () => {
    const root = makeTempDir("t3-shots-diff-ident-");
    const beforeDir = NodePath.join(root, "before");
    const afterDir = NodePath.join(root, "after");
    const outDir = NodePath.join(root, "out");

    const base = createRgbaImage(200, 120, [100, 100, 100, 255]);
    const withinFuzz = createRgbaImage(200, 120, [105, 105, 105, 255]); // ~2% < 3%
    writePng(NodePath.join(beforeDir, "home.png"), base);
    writePng(NodePath.join(afterDir, "home.png"), withinFuzz);

    expect(countDifferingPixels(base, withinFuzz, 3)).toBe(0);
    expect(countDifferingPixels(base, withinFuzz, 0)).toBe(200 * 120);

    const result = runPixelDiff({ beforeDir, afterDir, outDir });
    expect(result.rows).toEqual([]);
    expect(result.screens[0]?.status).toBe("no-change");
    expect(result.lines.some((line) => line.includes("home: no change"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(outDir, "sheet-home.png"))).toBe(false);
  });

  it("outlines a small change, writes sheet-*.png and rows.md, and handles large change warning", () => {
    const root = makeTempDir("t3-shots-diff-small-");
    const beforeDir = NodePath.join(root, "before");
    const afterDir = NodePath.join(root, "after");
    const outDir = NodePath.join(root, "out");

    // Landscape 500x300 with a small 20x20 changed square (< 5% of frame).
    const beforeSmall = createRgbaImage(500, 300, [240, 240, 240, 255]);
    const afterSmall = createRgbaImage(500, 300, [240, 240, 240, 255]);
    fillRect(afterSmall, 200, 120, 20, 20, [20, 20, 200, 255]);
    writePng(NodePath.join(beforeDir, "settings-dark.png"), beforeSmall);
    writePng(NodePath.join(afterDir, "settings-dark.png"), afterSmall);

    // Portrait 200x300 with a large 160x220 change (> 1/3 of frame).
    const beforeLarge = createRgbaImage(200, 300, [255, 255, 255, 255]);
    const afterLarge = createRgbaImage(200, 300, [255, 255, 255, 255]);
    fillRect(afterLarge, 20, 40, 160, 220, [10, 10, 10, 255]);
    writePng(NodePath.join(beforeDir, "mobile-view.png"), beforeLarge);
    writePng(NodePath.join(afterDir, "mobile-view.png"), afterLarge);

    const result = runPixelDiff({ beforeDir, afterDir, outDir });
    const smallSummary = result.screens.find((s) => s.stem === "settings-dark");
    expect(smallSummary?.status).toBe("changed");
    expect(smallSummary?.diffPixels).toBe(400);

    // Full shot uses width 420 (landscape), close-up uses min(cw, 440) and is outlined.
    expect(
      result.rows.some((row) => row.includes("![420](./") && row.includes("Settings Dark")),
    ).toBe(true);
    expect(result.rows.some((row) => row.includes("(outlined)"))).toBe(true);
    // Portrait full shot uses width 300.
    expect(
      result.rows.some((row) => row.includes("![300](./") && row.includes("Mobile View")),
    ).toBe(true);

    const largeSummary = result.screens.find((s) => s.stem === "mobile-view");
    expect(
      largeSummary?.notes.some(
        (note) => note.includes("covers") && note.includes("two changes or noise?"),
      ),
    ).toBe(true);

    // Verify #ff2d55 outline pixels exist in the outlined close-up and sheet PNGs decode cleanly.
    const closeFile = NodeFS.readdirSync(outDir).find((f) =>
      f.includes("settings-dark-1-after-close.png"),
    );
    expect(closeFile).toBeDefined();
    const closeImg = decodePng(NodeFS.readFileSync(NodePath.join(outDir, closeFile!)));
    expect(hasPixelColor(closeImg, DIFF_GUIDE_COLOR)).toBe(true);

    const sheet = decodePng(NodeFS.readFileSync(NodePath.join(outDir, "sheet-settings-dark.png")));
    expect(sheet.width).toBeGreaterThan(420);
    expect(sheet.height).toBeGreaterThan(100);
  });

  it("skips automatic close-ups when more than 6 regions change and applies --crops with outline and lines", () => {
    const root = makeTempDir("t3-shots-diff-many-");
    const beforeDir = NodePath.join(root, "before");
    const afterDir = NodePath.join(root, "after");
    const outMany = NodePath.join(root, "out-many");
    const outCrops = NodePath.join(root, "out-crops");

    // 7 well-separated changed blocks (> 6 regions layout shift).
    const beforeImg = createRgbaImage(900, 900, [255, 255, 255, 255]);
    const afterImg = createRgbaImage(900, 900, [255, 255, 255, 255]);
    const coords = [
      [20, 20],
      [250, 20],
      [500, 20],
      [750, 20],
      [20, 300],
      [450, 500],
      [750, 750],
    ] as const;
    for (const [x, y] of coords) {
      fillRect(afterImg, x, y, 20, 20, [0, 0, 0, 255]);
    }
    writePng(NodePath.join(beforeDir, "layout.png"), beforeImg);
    writePng(NodePath.join(afterDir, "layout.png"), afterImg);

    const autoResult = runPixelDiff({ beforeDir, afterDir, outDir: outMany });
    expect(autoResult.screens[0]?.regionCount).toBe(7);
    expect(autoResult.screens[0]?.line).toContain("7 regions, likely a layout shift");
    expect(autoResult.rows).toHaveLength(1); // Full shot row only

    const cropsFile = NodePath.join(root, "crops.txt");
    NodeFS.writeFileSync(
      cropsFile,
      [
        "# Hand-picked close-up",
        "layout 120x100+10+10 outline 20x20+20+20 line x=60 line y=50 -- Layout, header block",
      ].join("\n"),
    );

    const cropResult = runPixelDiff({ beforeDir, afterDir, outDir: outCrops, cropsFile });
    expect(cropResult.rows).toHaveLength(2);
    expect(cropResult.rows[1]).toContain("Layout, header block");
    expect(cropResult.rows[1]).toContain("![120](./");

    const cropImg = decodePng(
      NodeFS.readFileSync(NodePath.join(outCrops, "02-layout-1-after-close.png")),
    );
    expect(cropImg.width).toBe(120);
    expect(cropImg.height).toBe(100);
    // Guide line x=60 maps to x=50 in the crop (60 - 10), y=50 maps to y=40 (50 - 10).
    const verticalPixelIdx = (80 * cropImg.width + 50) * 4;
    expect([...cropImg.data.subarray(verticalPixelIdx, verticalPixelIdx + 4)]).toEqual([
      ...DIFF_GUIDE_COLOR,
    ]);
    const horizontalPixelIdx = (40 * cropImg.width + 90) * 4;
    expect([...cropImg.data.subarray(horizontalPixelIdx, horizontalPixelIdx + 4)]).toEqual([
      ...DIFF_GUIDE_COLOR,
    ]);
  });

  it("supports --noise, --check, --removed, new screens, and size mismatch", () => {
    const root = makeTempDir("t3-shots-diff-flags-");
    const beforeDir = NodePath.join(root, "before");
    const afterDir = NodePath.join(root, "after");
    const noiseDir = NodePath.join(root, "noise");
    const outDir = NodePath.join(root, "out");

    const white = createRgbaImage(160, 120, [255, 255, 255, 255]);
    const noisy = createRgbaImage(160, 120, [255, 255, 255, 255]);
    fillRect(noisy, 5, 5, 10, 10, [0, 0, 0, 255]);
    const changed = createRgbaImage(160, 120, [255, 255, 255, 255]);
    fillRect(changed, 60, 40, 20, 20, [10, 10, 250, 255]);
    const bigger = createRgbaImage(200, 120, [255, 255, 255, 255]);

    // Noisy changed screen
    writePng(NodePath.join(beforeDir, "noisy-screen.png"), white);
    writePng(NodePath.join(afterDir, "noisy-screen.png"), changed);
    writePng(NodePath.join(noiseDir, "noisy-screen.png"), noisy);

    // Check-only screen with a change (must get check-* files + sheet, no row in rows.md)
    writePng(NodePath.join(beforeDir, "guard.png"), white);
    writePng(NodePath.join(afterDir, "guard.png"), changed);
    writePng(NodePath.join(noiseDir, "guard.png"), white);

    // Removed screen
    writePng(NodePath.join(beforeDir, "old-screen.png"), white);

    // New screen
    writePng(NodePath.join(afterDir, "new-screen.png"), white);

    // Size mismatch screen
    writePng(NodePath.join(beforeDir, "mismatch.png"), white);
    writePng(NodePath.join(afterDir, "mismatch.png"), bigger);

    // Unmentioned before-only screen (left out)
    writePng(NodePath.join(beforeDir, "other-pr.png"), white);

    const result = runPixelDiff({
      beforeDir,
      afterDir,
      outDir,
      noiseDir,
      removed: ["old-screen"],
      check: ["guard"],
    });

    expect(result.screens.find((s) => s.stem === "noisy-screen")?.line).toContain(
      "noise=100 NOISY: settle longer or mask it",
    );
    expect(result.screens.find((s) => s.stem === "guard")?.line).toContain("check only,");
    expect(result.rows.some((row) => row.includes("Guard"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(outDir, "check-guard-before.png"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(outDir, "sheet-guard.png"))).toBe(true);

    expect(
      result.rows.some(
        (row) => row.includes("Old Screen (removed)") && row.includes("| Removed |"),
      ),
    ).toBe(true);
    expect(
      result.rows.some((row) => row.includes("New Screen (new)") && row.includes("| None |")),
    ).toBe(true);
    expect(result.screens.find((s) => s.stem === "mismatch")?.status).toBe("size-mismatch");
    expect(result.lines.some((line) => line.includes("1 before-only screens left out"))).toBe(true);

    expect(() => runPixelDiff({ beforeDir, afterDir, outDir, removed: ["new-screen"] })).toThrow(
      /not a before-only screen/,
    );
  });

  it("handles premultiplied alpha, fuzz 100%, 16-bit tRNS, thin outlines, and zero-area crops", () => {
    // Two fully transparent pixels with different RGB channels must compare equal.
    const transRed = createRgbaImage(4, 4, [255, 0, 0, 0]);
    const transGreen = createRgbaImage(4, 4, [0, 255, 0, 0]);
    expect(countDifferingPixels(transRed, transGreen, 0)).toBe(0);

    // fuzz 100% must match extreme RGBA pairs.
    const transBlack = createRgbaImage(4, 4, [0, 0, 0, 0]);
    const opaqueWhite = createRgbaImage(4, 4, [255, 255, 255, 255]);
    const opaqueBlack = createRgbaImage(4, 4, [0, 0, 0, 255]);
    expect(countDifferingPixels(transBlack, opaqueWhite, 100)).toBe(0);
    expect(countDifferingPixels(transBlack, opaqueBlack, 3)).toBe(16);

    // 16-bit big-endian tRNS sample with non-zero high byte must not falsely match 8-bit pixel.
    const rgbOutOfRangeTrns = buildCustomPng({
      width: 1,
      height: 1,
      colorType: 2,
      trns: new Uint8Array([0x01, 10, 0x00, 20, 0x00, 30]),
      rawScanlines: new Uint8Array([0, 10, 20, 30]),
    });
    expect([...decodePng(rgbOutOfRangeTrns).data]).toEqual([10, 20, 30, 255]);

    // 1px-tall outline must stay within its single row.
    const canvas = createRgbaImage(10, 10, [0, 0, 0, 255]);
    drawRectOutline(canvas, 2, 5, 6, 5, DIFF_GUIDE_COLOR, 2);
    expect([...canvas.data.subarray((4 * 10 + 3) * 4, (4 * 10 + 3) * 4 + 4)]).toEqual([
      0, 0, 0, 255,
    ]);
    expect([...canvas.data.subarray((5 * 10 + 3) * 4, (5 * 10 + 3) * 4 + 4)]).toEqual([
      ...DIFF_GUIDE_COLOR,
    ]);
    expect([...canvas.data.subarray((6 * 10 + 3) * 4, (6 * 10 + 3) * 4 + 4)]).toEqual([
      0, 0, 0, 255,
    ]);

    // Zero-dimension crop/outline geometry must be rejected.
    const root = makeTempDir("t3-shots-diff-zero-geom-");
    const beforeDir = NodePath.join(root, "before");
    const afterDir = NodePath.join(root, "after");
    const outDir = NodePath.join(root, "out");
    writePng(NodePath.join(beforeDir, "home.png"), createRgbaImage(20, 20, [0, 0, 0, 255]));
    writePng(NodePath.join(afterDir, "home.png"), createRgbaImage(20, 20, [255, 255, 255, 255]));
    const cropsFile = NodePath.join(root, "crops.txt");
    NodeFS.writeFileSync(cropsFile, "home 0x10+0+0 -- Invalid\n");
    expect(() => runPixelDiff({ beforeDir, afterDir, outDir, cropsFile })).toThrow(
      /positive width and height/,
    );
  });
});
