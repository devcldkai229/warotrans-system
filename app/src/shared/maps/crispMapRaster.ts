/**
 * Pure-TypeScript nearest-neighbor PNG upscaler for low-resolution ROS occupancy maps
 * on iOS and Android.
 *
 * Web renders small occupancy grids (`~75x89` to `~200x200`) sharply with CSS
 * `imageRendering: 'pixelated'`, whereas native `<Image>` uses bilinear filtering,
 * turning 1-pixel walls into blurred edges. Upscaling small map PNGs on-device with
 * integer nearest-neighbor replication produces crisp hard wall borders without
 * changing backend contracts or requiring extra native dependencies.
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

/** Maps with max dimension at or above this threshold are already sharp enough. */
const SKIP_MAX_DIMENSION = 600;
/** Target longest edge after integer nearest-neighbor replication. */
const TARGET_MAX_DIMENSION = 768;
/** Upper bound on upscaled pixel count to keep memory & decode time strictly bounded. */
const MAX_OUTPUT_PIXELS = 1_000_000;
const MAX_SCALE_FACTOR = 10;

const COLOR_TYPE_BPP: Readonly<Record<number, number>> = {
  0: 1, // Grayscale
  2: 3, // RGB
  3: 1, // Indexed (palette)
  4: 2, // Grayscale + Alpha
  6: 4, // RGBA
};

const CODE_LENGTH_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export interface DecodedPng {
  width: number;
  height: number;
  colorType: number;
  bpp: number;
  pixels: Uint8Array;
  plte?: Uint8Array;
  trns?: Uint8Array;
}

export interface UpscaledPngResult {
  width: number;
  height: number;
  scale: number;
  bytes: Uint8Array;
  dataUri: string;
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  const len = buf.length;
  let i = 0;
  while (i < len) {
    const end = Math.min(i + 5552, len);
    for (; i < end; i++) {
      a += buf[i];
      b += a;
    }
    a %= MOD;
    b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

interface HuffmanTree {
  counts: Int32Array;
  symbols: Int32Array;
  maxBits: number;
}

function buildHuffmanTree(lengths: Uint8Array, count: number): HuffmanTree {
  const counts = new Int32Array(16);
  let maxBits = 0;
  for (let i = 0; i < count; i++) {
    const len = lengths[i];
    if (len > 15) {
      throw new Error('Invalid Huffman code length');
    }
    counts[len]++;
    if (len > maxBits) maxBits = len;
  }
  const offsets = new Int32Array(16);
  let total = 0;
  for (let bits = 1; bits <= 15; bits++) {
    offsets[bits] = total;
    total += counts[bits];
  }
  const symbols = new Int32Array(total);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym];
    if (len !== 0) {
      symbols[offsets[len]++] = sym;
    }
  }
  return { counts, symbols, maxBits };
}

const FIXED_LIT_TREE = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildHuffmanTree(lengths, 288);
})();

const FIXED_DIST_TREE = (() => {
  const lengths = new Uint8Array(32);
  lengths.fill(5, 0, 32);
  return buildHuffmanTree(lengths, 32);
})();

function inflateZlib(data: Uint8Array, expectedSize: number): Uint8Array {
  if (data.length < 6) throw new Error('Truncated zlib stream');
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) {
    throw new Error('Invalid zlib header');
  }
  let bytePos = 2 + ((flg & 0x20) !== 0 ? 4 : 0);
  let bitBuf = 0;
  let bitCount = 0;

  const ensureBits = (n: number) => {
    while (bitCount < n) {
      if (bytePos >= data.length) throw new Error('Unexpected end of DEFLATE stream');
      bitBuf |= data[bytePos++] << bitCount;
      bitCount += 8;
    }
  };

  const readBits = (n: number): number => {
    if (n === 0) return 0;
    ensureBits(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decodeSymbol = (tree: HuffmanTree): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tree.maxBits; len++) {
      ensureBits(1);
      code |= bitBuf & 1;
      bitBuf >>>= 1;
      bitCount -= 1;
      const count = tree.counts[len];
      if (code - count < first) {
        return tree.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error('Invalid Huffman symbol');
  };

  let out = new Uint8Array(Math.max(expectedSize, 1024));
  let outPos = 0;

  const grow = (needed: number) => {
    if (outPos + needed <= out.length) return;
    let nextLen = out.length * 2;
    while (nextLen < outPos + needed) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(out.subarray(0, outPos));
    out = next;
  };

  let isFinal = 0;
  while (isFinal === 0) {
    isFinal = readBits(1);
    const btype = readBits(2);

    if (btype === 0) {
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > data.length) throw new Error('Truncated stored block');
      const len = data[bytePos] | (data[bytePos + 1] << 8);
      const nlen = data[bytePos + 2] | (data[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen || bytePos + len > data.length) {
        throw new Error('Corrupt stored block');
      }
      grow(len);
      out.set(data.subarray(bytePos, bytePos + len), outPos);
      bytePos += len;
      outPos += len;
      continue;
    }

    let litTree: HuffmanTree;
    let distTree: HuffmanTree;

    if (btype === 1) {
      litTree = FIXED_LIT_TREE;
      distTree = FIXED_DIST_TREE;
    } else if (btype === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const clLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        clLengths[CODE_LENGTH_ORDER[i]] = readBits(3);
      }
      const clTree = buildHuffmanTree(clLengths, 19);
      const totalCodes = hlit + hdist;
      const lengths = new Uint8Array(totalCodes);
      let idx = 0;
      while (idx < totalCodes) {
        const sym = decodeSymbol(clTree);
        if (sym < 16) {
          lengths[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) throw new Error('Invalid repeat code');
          const repeat = readBits(2) + 3;
          const prev = lengths[idx - 1];
          for (let r = 0; r < repeat && idx < totalCodes; r++) {
            lengths[idx++] = prev;
          }
        } else if (sym === 17) {
          const repeat = readBits(3) + 3;
          idx = Math.min(totalCodes, idx + repeat);
        } else if (sym === 18) {
          const repeat = readBits(7) + 11;
          idx = Math.min(totalCodes, idx + repeat);
        } else {
          throw new Error('Invalid code-length symbol');
        }
      }
      litTree = buildHuffmanTree(lengths.subarray(0, hlit), hlit);
      distTree = buildHuffmanTree(lengths.subarray(hlit, totalCodes), hdist);
    } else {
      throw new Error('Invalid DEFLATE block type');
    }

    for (;;) {
      const sym = decodeSymbol(litTree);
      if (sym < 256) {
        grow(1);
        out[outPos++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const lenIdx = sym - 257;
        if (lenIdx < 0 || lenIdx >= LEN_BASE.length) {
          throw new Error('Invalid length symbol');
        }
        const length = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx]);
        const distSym = decodeSymbol(distTree);
        if (distSym < 0 || distSym >= DIST_BASE.length) {
          throw new Error('Invalid distance symbol');
        }
        const dist = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
        if (dist > outPos) throw new Error('Invalid back-reference distance');
        grow(length);
        let src = outPos - dist;
        for (let i = 0; i < length; i++) {
          out[outPos++] = out[src++];
        }
      }
    }
  }

  return out.subarray(0, outPos);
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

export function decodePng(bytes: Uint8Array): DecodedPng | null {
  if (bytes.length < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let plte: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatParts: Uint8Array[] = [];
  let totalIdat = 0;

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;

    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );

    if (type === 'IHDR') {
      if (length !== 13) return null;
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];
      if (compression !== 0 || filter !== 0 || interlace !== 0) return null;
    } else if (type === 'PLTE') {
      plte = bytes.slice(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.slice(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
      totalIdat += length;
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  const bpp = COLOR_TYPE_BPP[colorType];
  if (!bpp || bitDepth !== 8 || width <= 0 || height <= 0 || totalIdat === 0) {
    return null;
  }

  const zlibData = new Uint8Array(totalIdat);
  let pos = 0;
  for (const part of idatParts) {
    zlibData.set(part, pos);
    pos += part.length;
  }

  const stride = width * bpp;
  const expectedRaw = height * (stride + 1);
  let raw: Uint8Array;
  try {
    raw = inflateZlib(zlibData, expectedRaw);
  } catch {
    return null;
  }
  if (raw.length < expectedRaw) return null;

  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rawRowStart = y * (stride + 1);
    const filterType = raw[rawRowStart];
    const rowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const value = raw[rawRowStart + 1 + x];
      const a = x >= bpp ? pixels[rowStart + x - bpp] : 0;
      const b = y > 0 ? pixels[prevRowStart + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[prevRowStart + x - bpp] : 0;

      if (filterType === 0) {
        pixels[rowStart + x] = value;
      } else if (filterType === 1) {
        pixels[rowStart + x] = (value + a) & 0xff;
      } else if (filterType === 2) {
        pixels[rowStart + x] = (value + b) & 0xff;
      } else if (filterType === 3) {
        pixels[rowStart + x] = (value + ((a + b) >>> 1)) & 0xff;
      } else if (filterType === 4) {
        pixels[rowStart + x] = (value + paethPredictor(a, b, c)) & 0xff;
      } else {
        return null;
      }
    }
  }

  return { width, height, colorType, bpp, pixels, plte, trns };
}

function encodePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function encodeStoredZlib(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let src = 0;
  let dst = 2;

  for (let i = 0; i < blockCount; i++) {
    const len = Math.min(MAX_BLOCK, raw.length - src);
    const isFinal = i === blockCount - 1 ? 1 : 0;
    const nlen = len ^ 0xffff;
    out[dst++] = isFinal;
    out[dst++] = len & 0xff;
    out[dst++] = (len >>> 8) & 0xff;
    out[dst++] = nlen & 0xff;
    out[dst++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(raw.subarray(src, src + len), dst);
      src += len;
      dst += len;
    }
  }

  writeU32BE(out, dst, adler32(raw));
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  const parts: string[] = [];
  const CHUNK = 24_000; // multiple of 3 to avoid mid-stream padding
  for (let start = 0; start < len; start += CHUNK) {
    const end = Math.min(start + CHUNK, len);
    let chunk = '';
    let i = start;
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      chunk +=
        BASE64_CHARS[(n >>> 18) & 63] +
        BASE64_CHARS[(n >>> 12) & 63] +
        BASE64_CHARS[(n >>> 6) & 63] +
        BASE64_CHARS[n & 63];
    }
    if (i < end) {
      const b0 = bytes[i];
      const b1 = i + 1 < end ? bytes[i + 1] : 0;
      const n = (b0 << 16) | (b1 << 8);
      chunk +=
        BASE64_CHARS[(n >>> 18) & 63] +
        BASE64_CHARS[(n >>> 12) & 63] +
        (i + 1 < end ? BASE64_CHARS[(n >>> 6) & 63] : '=') +
        '=';
    }
    parts.push(chunk);
  }
  return parts.join('');
}

export function computeNearestScale(width: number, height: number): number {
  const maxDim = Math.max(width, height);
  if (maxDim <= 0 || maxDim >= SKIP_MAX_DIMENSION) return 1;
  let scale = Math.min(MAX_SCALE_FACTOR, Math.ceil(TARGET_MAX_DIMENSION / maxDim));
  while (scale > 1 && width * scale * height * scale > MAX_OUTPUT_PIXELS) {
    scale -= 1;
  }
  return Math.max(1, scale);
}

export interface UpscalePngOptions {
  /** Remap light occupancy-grid pixels to dark-mode obsidian floor & architectural walls. */
  dark?: boolean;
}

/**
 * Maps an 8-bit occupancy-grid luminance channel from Light Mode (white floor 254,
 * gray unknown 205, black wall 0) into Dark Mode (obsidian floor 27, deep unknown 16,
 * crisp architectural slate wall 136), matching the web CSS filter on iOS and Android
 * where CSS `filter: invert(...)` is unsupported on native views.
 */
export function mapDarkRasterChannel(value: number): number {
  if (value >= 230) return 27;
  if (value >= 198 && value <= 212) return 16;
  if (value <= 40) return 136;
  const n = value / 255;
  const inverted = n * 0.10 + (1 - n) * 0.90;
  const contrasted = (inverted - 0.5) * 0.84 + 0.5;
  const darkened = contrasted * 0.64;
  return Math.max(0, Math.min(255, Math.round(darkened * 255)));
}

/**
 * Upscale a small PNG with exact integer nearest-neighbor replication and optional
 * dark-mode pixel remapping, returning a valid PNG data URI. Returns `null` when the
 * input is not a supported 8-bit PNG or neither upscaling nor dark remapping is needed.
 */
export function upscalePngNearestNeighbor(
  bytes: Uint8Array,
  options?: UpscalePngOptions,
): UpscaledPngResult | null {
  const decoded = decodePng(bytes);
  if (!decoded) return null;

  const dark = Boolean(options?.dark);
  const scale = computeNearestScale(decoded.width, decoded.height);
  if (scale <= 1 && !dark) return null;

  const { width, height, bpp, colorType, pixels, plte, trns } = decoded;
  const outWidth = width * scale;
  const outHeight = height * scale;
  const outRowLen = 1 + outWidth * bpp;
  const rawOut = new Uint8Array(outHeight * outRowLen);
  const expandedRow = new Uint8Array(outRowLen);
  const srcStride = width * bpp;
  const colorChannels = colorType === 4 ? 1 : colorType === 6 ? 3 : bpp;

  for (let y = 0; y < height; y++) {
    expandedRow[0] = 0; // Filter: None
    const srcRow = y * srcStride;
    let dst = 1;
    if (bpp === 1) {
      for (let x = 0; x < width; x++) {
        const rawPx = pixels[srcRow + x];
        const px = dark && colorType === 0 ? mapDarkRasterChannel(rawPx) : rawPx;
        for (let r = 0; r < scale; r++) {
          expandedRow[dst++] = px;
        }
      }
    } else {
      for (let x = 0; x < width; x++) {
        const p = srcRow + x * bpp;
        for (let r = 0; r < scale; r++) {
          for (let c = 0; c < bpp; c++) {
            const rawVal = pixels[p + c];
            expandedRow[dst++] =
              dark && c < colorChannels ? mapDarkRasterChannel(rawVal) : rawVal;
          }
        }
      }
    }
    const baseOutRow = y * scale * outRowLen;
    for (let ry = 0; ry < scale; ry++) {
      rawOut.set(expandedRow, baseOutRow + ry * outRowLen);
    }
  }

  let outPlte = plte;
  if (dark && colorType === 3 && plte) {
    outPlte = new Uint8Array(plte.length);
    for (let i = 0; i < plte.length; i++) {
      outPlte[i] = mapDarkRasterChannel(plte[i]);
    }
  }

  const ihdrData = new Uint8Array(13);
  writeU32BE(ihdrData, 0, outWidth);
  writeU32BE(ihdrData, 4, outHeight);
  ihdrData[8] = 8;
  ihdrData[9] = colorType;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const chunks: Uint8Array[] = [
    PNG_SIGNATURE,
    encodePngChunk('IHDR', ihdrData),
  ];
  if (outPlte) chunks.push(encodePngChunk('PLTE', outPlte));
  if (trns) chunks.push(encodePngChunk('tRNS', trns));
  chunks.push(encodePngChunk('IDAT', encodeStoredZlib(rawOut)));
  chunks.push(encodePngChunk('IEND', new Uint8Array(0)));

  let totalLength = 0;
  for (const chunk of chunks) totalLength += chunk.length;
  const outBytes = new Uint8Array(totalLength);
  let writeOffset = 0;
  for (const chunk of chunks) {
    outBytes.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }

  return {
    width: outWidth,
    height: outHeight,
    scale,
    bytes: outBytes,
    dataUri: `data:image/png;base64,${bytesToBase64(outBytes)}`,
  };
}
