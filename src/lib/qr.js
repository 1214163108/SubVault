/**
 * Minimal offline QR Code encoder (byte mode, error-correction level M,
 * versions 1–20, i.e. up to 213 bytes at version 10 and 669 bytes at 20).
 *
 * Used only to export a TOTP/HOTP `otpauth://` URI as a QR image so another
 * authenticator app can import it. Pure local computation, no dependencies.
 * Follows ISO/IEC 18004; the layout matches Nayuki's reference implementation.
 */

const ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const NUM_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
const TOTAL_CODEWORDS = [-1, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991, 1085];
const ALIGN = [
  -1, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78],
  [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90],
];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function mul(a, b) {
  return a && b ? EXP[LOG[a] + LOG[b]] : 0;
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= mul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, gen) {
  const res = new Uint8Array(gen.length - 1);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[res.length - 1] = 0;
    for (let i = 0; i < res.length; i++) res[i] ^= mul(gen[i + 1], factor);
  }
  return res;
}

function dataCodewordsFor(version) {
  return TOTAL_CODEWORDS[version] - ECC_PER_BLOCK[version] * NUM_BLOCKS[version];
}

/** Largest payload in bytes that fits a version at level M. */
export function qrByteCapacity(version) {
  if (version < 1 || version > 20) return 0;
  const countBits = version <= 9 ? 8 : 16;
  return Math.floor((dataCodewordsFor(version) * 8 - 4 - countBits) / 8);
}

function chooseVersion(byteLength) {
  for (let v = 1; v <= 20; v++) {
    if (byteLength <= qrByteCapacity(v)) return v;
  }
  return 0;
}

function encodeDataCodewords(bytes, version) {
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capacityBits = dataCodewordsFor(version) * 8;
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  let pad = 0xec;
  while (out.length < dataCodewordsFor(version)) {
    out.push(pad);
    pad ^= 0xec ^ 0x11;
  }
  return out;
}

function interleave(data, version) {
  const numBlocks = NUM_BLOCKS[version];
  const eccLen = ECC_PER_BLOCK[version];
  const totalData = dataCodewordsFor(version);
  const shortLen = Math.floor(totalData / numBlocks);
  const numLong = totalData % numBlocks;
  const gen = rsGenerator(eccLen);
  const blocks = [];
  let k = 0;
  for (let b = 0; b < numBlocks; b++) {
    const len = shortLen + (b >= numBlocks - numLong ? 1 : 0);
    const dat = data.slice(k, k + len);
    k += len;
    blocks.push({ dat, ecc: rsRemainder(dat, gen) });
  }
  const out = [];
  for (let i = 0; i < shortLen + 1; i++) {
    for (let b = 0; b < numBlocks; b++) if (i < blocks[b].dat.length) out.push(blocks[b].dat[i]);
  }
  for (let i = 0; i < eccLen; i++) {
    for (let b = 0; b < numBlocks; b++) out.push(blocks[b].ecc[i]);
  }
  return out;
}

function buildMatrix(version, codewords, mask) {
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const setFn = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y][x] = dark ? 1 : 0;
    reserved[y][x] = 1;
  };

  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  for (let i = 8; i < size - 8; i++) {
    setFn(i, 6, i % 2 === 0);
    setFn(6, i, i % 2 === 0);
  }

  const pos = ALIGN[version];
  for (const ax of pos) {
    for (const ay of pos) {
      if (
        (ax === 6 && ay === 6) ||
        (ax === 6 && ay === size - 7) ||
        (ax === size - 7 && ay === 6)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(ax + dx, ay + dy, dist !== 1);
        }
      }
    }
  }

  // Format information (level M -> format bits 0b00).
  const fmtData = (0b00 << 3) | mask;
  let rem = fmtData << 10;
  for (let i = 14; i >= 10; i--) if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  const fmtBits = ((fmtData << 10) | rem) ^ 0x5412;
  const fmt = (i) => (fmtBits >>> i) & 1;
  for (let i = 0; i <= 5; i++) setFn(8, i, fmt(i));
  setFn(8, 7, fmt(6));
  setFn(8, 8, fmt(7));
  setFn(7, 8, fmt(8));
  for (let i = 9; i < 15; i++) setFn(14 - i, 8, fmt(i));
  for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, fmt(i));
  for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, fmt(i));
  setFn(8, size - 8, true); // dark module

  if (version >= 7) {
    let vrem = version;
    for (let i = 0; i < 12; i++) vrem = (vrem << 1) ^ ((vrem >>> 11) * 0x1f25);
    const vbits = (version << 12) | vrem;
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Data bits, MSB first.
  const bits = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (reserved[y][x]) continue;
        let dark = false;
        if (bitIndex < bits.length) dark = bits[bitIndex] === 1;
        bitIndex++;
        if (mask === 0 && (x + y) % 2 === 0) dark = !dark;
        modules[y][x] = dark ? 1 : 0;
      }
    }
  }
  return { size, modules };
}

/**
 * Encode text (UTF-8) as a QR matrix.
 * @returns {{size:number, version:number, modules:Uint8Array[]}}
 */
export function encodeQr(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const version = chooseVersion(bytes.length);
  if (!version) throw new Error('内容过长，无法生成二维码');
  const data = encodeDataCodewords(bytes, version);
  const codewords = interleave(data, version);
  const { size, modules } = buildMatrix(version, codewords, 0);
  return { size, version, modules };
}

/**
 * Paint a QR code onto a 2D canvas with a 4-module quiet zone.
 * Returns the pixel size drawn on each side.
 */
export function drawQrToCanvas(canvas, text, options = {}) {
  const { size: qrSize, modules } = encodeQr(text);
  const margin = Number.isFinite(options.margin) ? options.margin : 4;
  const total = qrSize + margin * 2;
  const scale = Math.max(1, Math.floor((Number(options.size) || 240) / total));
  const pixels = total * scale;
  canvas.width = pixels;
  canvas.height = pixels;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法绘制二维码');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pixels, pixels);
  ctx.fillStyle = '#000000';
  for (let y = 0; y < qrSize; y++) {
    for (let x = 0; x < qrSize; x++) {
      if (modules[y][x]) ctx.fillRect((x + margin) * scale, (y + margin) * scale, scale, scale);
    }
  }
  return pixels;
}
