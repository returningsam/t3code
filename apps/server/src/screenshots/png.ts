// @effect-diagnostics nodeBuiltinImport:off -- Uses node:zlib for pure-TS PNG compression without npm dependencies.
import * as NodeZlib from "node:zlib";

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export type PngFilterType = 0 | 1 | 2 | 3 | 4;
export type PngFilterMode = PngFilterType | "auto";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, initial = 0xffffffff): number {
  let crc = initial >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function writeUInt32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function bytesPerPixelForColorType(colorType: number): number {
  switch (colorType) {
    case 0: // Grayscale
    case 3: // Palette
      return 1;
    case 2: // RGB
      return 3;
    case 4: // Grayscale + Alpha
      return 2;
    case 6: // RGBA
      return 4;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  if (bytes.length < 33) {
    throw new Error("Invalid PNG: file too short.");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature.");
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let compression = -1;
  let filterMethod = -1;
  let interlace = -1;
  let sawIhdr = false;
  let sawIend = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Array<Uint8Array> = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readUInt32BE(bytes, offset);
    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcOffset = dataEnd;
    if (crcOffset + 4 > bytes.length) {
      throw new Error("Invalid PNG: truncated chunk.");
    }

    const expectedCrc = readUInt32BE(bytes, crcOffset);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error("Invalid PNG: chunk CRC mismatch.");
    }

    const type = String.fromCharCode(typeBytes[0]!, typeBytes[1]!, typeBytes[2]!, typeBytes[3]!);
    const chunkData = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      if (length !== 13) throw new Error("Invalid PNG: malformed IHDR chunk.");
      width = readUInt32BE(chunkData, 0);
      height = readUInt32BE(chunkData, 4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      compression = chunkData[10]!;
      filterMethod = chunkData[11]!;
      interlace = chunkData[12]!;
      sawIhdr = true;
    } else if (type === "PLTE") {
      if (length % 3 !== 0) throw new Error("Invalid PNG: malformed PLTE chunk.");
      palette = chunkData;
    } else if (type === "tRNS") {
      trns = chunkData;
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }

    offset = crcOffset + 4;
  }

  if (!sawIhdr || !sawIend) {
    throw new Error("Invalid PNG: missing IHDR or IEND chunk.");
  }
  if (width <= 0 || height <= 0) {
    throw new Error("Invalid PNG: dimensions must be positive.");
  }
  if (compression !== 0 || filterMethod !== 0) {
    throw new Error(`Unsupported PNG compression/filter method: ${compression}/${filterMethod}.`);
  }
  if (interlace !== 0) {
    throw new Error("Unsupported PNG: interlaced PNGs are not supported.");
  }
  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth: ${bitDepth} (only 8-bit is supported).`);
  }

  const bpp = bytesPerPixelForColorType(colorType);
  if (colorType === 3 && palette === null) {
    throw new Error("Invalid PNG: palette image missing PLTE chunk.");
  }

  const totalIdat = idatChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const compressed = new Uint8Array(totalIdat);
  let idatPos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, idatPos);
    idatPos += chunk.length;
  }

  const inflated = NodeZlib.inflateSync(compressed);
  const stride = width * bpp;
  const expectedLength = height * (1 + stride);
  if (inflated.length < expectedLength) {
    throw new Error(
      `Invalid PNG: decompressed data too short (${inflated.length} < ${expectedLength}).`,
    );
  }

  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * (1 + stride);
    const filter = inflated[srcRow]!;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const byte = inflated[srcRow + 1 + x]!;
      const left = x >= bpp ? raw[dstRow + x - bpp]! : 0;
      const up = y > 0 ? raw[prevRow + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? raw[prevRow + x - bpp]! : 0;

      let value: number;
      switch (filter) {
        case 0:
          value = byte;
          break;
        case 1:
          value = (byte + left) & 0xff;
          break;
        case 2:
          value = (byte + up) & 0xff;
          break;
        case 3:
          value = (byte + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          value = (byte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Invalid PNG: unknown scanline filter type ${filter}.`);
      }
      raw[dstRow + x] = value;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(raw);
  } else if (colorType === 2) {
    const trnsR = trns !== null && trns.length >= 6 ? (trns[0]! << 8) | trns[1]! : -1;
    const trnsG = trns !== null && trns.length >= 6 ? (trns[2]! << 8) | trns[3]! : -1;
    const trnsB = trns !== null && trns.length >= 6 ? (trns[4]! << 8) | trns[5]! : -1;
    for (let i = 0, o = 0; i < raw.length; i += 3, o += 4) {
      const r = raw[i]!;
      const g = raw[i + 1]!;
      const b = raw[i + 2]!;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
    }
  } else if (colorType === 0) {
    const trnsGray = trns !== null && trns.length >= 2 ? (trns[0]! << 8) | trns[1]! : -1;
    for (let i = 0, o = 0; i < raw.length; i += 1, o += 4) {
      const gray = raw[i]!;
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = gray === trnsGray ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, o = 0; i < raw.length; i += 2, o += 4) {
      const gray = raw[i]!;
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = raw[i + 1]!;
    }
  } else if (colorType === 3) {
    const paletteEntries = palette!.length / 3;
    for (let i = 0, o = 0; i < raw.length; i += 1, o += 4) {
      const idx = raw[i]!;
      if (idx >= paletteEntries) {
        throw new Error(`Invalid PNG: palette index ${idx} out of range.`);
      }
      rgba[o] = palette![idx * 3]!;
      rgba[o + 1] = palette![idx * 3 + 1]!;
      rgba[o + 2] = palette![idx * 3 + 2]!;
      rgba[o + 3] = trns !== null && idx < trns.length ? trns[idx]! : 255;
    }
  }

  return { width, height, data: rgba };
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeUInt32BE(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const checksum = crc32(chunk.subarray(4, 8 + data.length));
  writeUInt32BE(chunk, 8 + data.length, checksum);
  return chunk;
}

function filterScanline(
  src: Uint8Array,
  rowOffset: number,
  prevOffset: number,
  stride: number,
  bpp: number,
  filter: PngFilterType,
  out: Uint8Array,
): number {
  let score = 0;
  for (let x = 0; x < stride; x += 1) {
    const byte = src[rowOffset + x]!;
    const left = x >= bpp ? src[rowOffset + x - bpp]! : 0;
    const up = prevOffset >= 0 ? src[prevOffset + x]! : 0;
    const upLeft = prevOffset >= 0 && x >= bpp ? src[prevOffset + x - bpp]! : 0;

    let filtered: number;
    switch (filter) {
      case 0:
        filtered = byte;
        break;
      case 1:
        filtered = (byte - left) & 0xff;
        break;
      case 2:
        filtered = (byte - up) & 0xff;
        break;
      case 3:
        filtered = (byte - ((left + up) >>> 1)) & 0xff;
        break;
      case 4:
        filtered = (byte - paethPredictor(left, up, upLeft)) & 0xff;
        break;
    }
    out[x] = filtered;
    score += filtered < 128 ? filtered : 256 - filtered;
  }
  return score;
}

export function encodePng(
  image: RgbaImage,
  options?: { readonly filter?: PngFilterMode },
): Uint8Array {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("Invalid RGBA image dimensions.");
  }
  if (data.length !== width * height * 4) {
    throw new Error(
      `Invalid RGBA buffer length: expected ${width * height * 4}, got ${data.length}.`,
    );
  }

  const bpp = 4;
  const stride = width * bpp;
  const filterMode = options?.filter ?? "auto";
  const raw = new Uint8Array(height * (1 + stride));
  const candidate = new Uint8Array(stride);
  const best = new Uint8Array(stride);

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * stride;
    const prevOffset = y > 0 ? (y - 1) * stride : -1;
    const dstOffset = y * (1 + stride);

    if (filterMode !== "auto") {
      raw[dstOffset] = filterMode;
      filterScanline(data, rowOffset, prevOffset, stride, bpp, filterMode, candidate);
      raw.set(candidate, dstOffset + 1);
    } else {
      let bestFilter: PngFilterType = 0;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const filter of [0, 1, 2, 3, 4] as const) {
        const score = filterScanline(data, rowOffset, prevOffset, stride, bpp, filter, candidate);
        if (score < bestScore) {
          bestScore = score;
          bestFilter = filter;
          best.set(candidate);
        }
      }
      raw[dstOffset] = bestFilter;
      raw.set(best, dstOffset + 1);
    }
  }

  const ihdr = new Uint8Array(13);
  writeUInt32BE(ihdr, 0, width);
  writeUInt32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const compressed = NodeZlib.deflateSync(raw);
  const ihdrChunk = makeChunk("IHDR", ihdr);
  const idatChunk = makeChunk("IDAT", compressed);
  const iendChunk = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let pos = 0;
  out.set(PNG_SIGNATURE, pos);
  pos += PNG_SIGNATURE.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
}

export function createRgbaImage(
  width: number,
  height: number,
  fill: readonly [number, number, number, number] = [0, 0, 0, 255],
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill[0];
    data[i + 1] = fill[1];
    data[i + 2] = fill[2];
    data[i + 3] = fill[3];
  }
  return { width, height, data };
}

export function cropRgbaImage(
  image: RgbaImage,
  x: number,
  y: number,
  width: number,
  height: number,
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  const srcStride = image.width * 4;
  const dstStride = width * 4;
  for (let row = 0; row < height; row += 1) {
    const srcStart = (y + row) * srcStride + x * 4;
    data.set(image.data.subarray(srcStart, srcStart + dstStride), row * dstStride);
  }
  return { width, height, data };
}

function cloneRgbaImage(image: RgbaImage): RgbaImage {
  return { width: image.width, height: image.height, data: new Uint8Array(image.data) };
}

export function blitRgbaImage(
  target: RgbaImage,
  source: RgbaImage,
  destX: number,
  destY: number,
): void {
  const srcStride = source.width * 4;
  const dstStride = target.width * 4;
  for (let row = 0; row < source.height; row += 1) {
    const ty = destY + row;
    if (ty < 0 || ty >= target.height) continue;
    const srcStart = row * srcStride;
    const dstStart = ty * dstStride + destX * 4;
    target.data.set(source.data.subarray(srcStart, srcStart + srcStride), dstStart);
  }
}

/** Resizes an RGBA image proportionally to `targetWidth` using bilinear / box sampling. */
export function resizeRgbaToWidth(image: RgbaImage, targetWidth: number): RgbaImage {
  if (targetWidth <= 0 || image.width === targetWidth) {
    return cloneRgbaImage(image);
  }
  const scale = targetWidth / image.width;
  const targetHeight = Math.max(1, Math.round(image.height * scale));
  const data = new Uint8Array(targetWidth * targetHeight * 4);

  const ratioX = image.width / targetWidth;
  const ratioY = image.height / targetHeight;

  if (scale < 1) {
    // Area averaging produces crisp downscaled contact sheets without aliasing.
    for (let y = 0; y < targetHeight; y += 1) {
      const sy0 = y * ratioY;
      const sy1 = Math.min(image.height, (y + 1) * ratioY);
      const iy0 = Math.floor(sy0);
      const iy1 = Math.min(image.height - 1, Math.ceil(sy1) - 1);
      for (let x = 0; x < targetWidth; x += 1) {
        const sx0 = x * ratioX;
        const sx1 = Math.min(image.width, (x + 1) * ratioX);
        const ix0 = Math.floor(sx0);
        const ix1 = Math.min(image.width - 1, Math.ceil(sx1) - 1);
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let weightSum = 0;
        for (let sy = iy0; sy <= iy1; sy += 1) {
          const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
          const rowOff = sy * image.width * 4;
          for (let sx = ix0; sx <= ix1; sx += 1) {
            const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
            const w = wx * wy;
            const idx = rowOff + sx * 4;
            r += image.data[idx]! * w;
            g += image.data[idx + 1]! * w;
            b += image.data[idx + 2]! * w;
            a += image.data[idx + 3]! * w;
            weightSum += w;
          }
        }
        const out = (y * targetWidth + x) * 4;
        if (weightSum > 0) {
          data[out] = Math.round(r / weightSum);
          data[out + 1] = Math.round(g / weightSum);
          data[out + 2] = Math.round(b / weightSum);
          data[out + 3] = Math.round(a / weightSum);
        }
      }
    }
    return { width: targetWidth, height: targetHeight, data };
  }

  // Bilinear upscaling when a crop is narrower than its target width.
  for (let y = 0; y < targetHeight; y += 1) {
    const sy = Math.min(image.height - 1, (y + 0.5) * ratioY - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(image.height - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    for (let x = 0; x < targetWidth; x += 1) {
      const sx = Math.min(image.width - 1, (x + 0.5) * ratioX - 0.5);
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(image.width - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const out = (y * targetWidth + x) * 4;
      const i00 = (y0 * image.width + x0) * 4;
      const i10 = (y0 * image.width + x1) * 4;
      const i01 = (y1 * image.width + x0) * 4;
      const i11 = (y1 * image.width + x1) * 4;
      for (let c = 0; c < 4; c += 1) {
        const top = image.data[i00 + c]! * (1 - fx) + image.data[i10 + c]! * fx;
        const bottom = image.data[i01 + c]! * (1 - fx) + image.data[i11 + c]! * fx;
        data[out + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return { width: targetWidth, height: targetHeight, data };
}

function setPixel(
  image: RgbaImage,
  x: number,
  y: number,
  color: readonly [number, number, number, number],
): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const idx = (y * image.width + x) * 4;
  image.data[idx] = color[0];
  image.data[idx + 1] = color[1];
  image.data[idx + 2] = color[2];
  image.data[idx + 3] = color[3];
}

export function drawRectOutline(
  image: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: readonly [number, number, number, number],
  strokeWidth = 2,
): void {
  const left = Math.min(x0, x1);
  const right = Math.max(x0, x1);
  const top = Math.min(y0, y1);
  const bottom = Math.max(y0, y1);
  if (right < 0 || bottom < 0 || left >= image.width || top >= image.height) return;
  const clampedLeft = Math.max(0, left);
  const clampedRight = Math.min(image.width - 1, right);
  const clampedTop = Math.max(0, top);
  const clampedBottom = Math.min(image.height - 1, bottom);
  const horizontalStroke = Math.min(strokeWidth, bottom - top + 1);
  const verticalStroke = Math.min(strokeWidth, right - left + 1);
  for (let t = 0; t < horizontalStroke; t += 1) {
    const topY = top + t;
    const bottomY = bottom - t;
    for (let x = clampedLeft; x <= clampedRight; x += 1) {
      setPixel(image, x, topY, color);
      setPixel(image, x, bottomY, color);
    }
  }
  for (let t = 0; t < verticalStroke; t += 1) {
    const leftX = left + t;
    const rightX = right - t;
    for (let y = clampedTop; y <= clampedBottom; y += 1) {
      setPixel(image, leftX, y, color);
      setPixel(image, rightX, y, color);
    }
  }
}

export function drawGuideLine(
  image: RgbaImage,
  axis: "x" | "y",
  at: number,
  color: readonly [number, number, number, number],
  strokeWidth = 2,
): void {
  if (axis === "x") {
    for (let t = 0; t < strokeWidth; t += 1) {
      const x = at + t;
      for (let y = 0; y < image.height; y += 1) {
        setPixel(image, x, y, color);
      }
    }
  } else {
    for (let t = 0; t < strokeWidth; t += 1) {
      const y = at + t;
      for (let x = 0; x < image.width; x += 1) {
        setPixel(image, x, y, color);
      }
    }
  }
}
