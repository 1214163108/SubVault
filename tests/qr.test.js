import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { encodeQr, qrByteCapacity } from '../src/lib/qr.js';

const vendorPath = path.join(import.meta.dirname, '..', 'src', 'vendor', 'jsqr.min.js');
const vendorSource = fs.readFileSync(vendorPath, 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', vendorSource)(mod, mod.exports);
const jsQR = mod.exports.default || mod.exports;

function decode(text) {
  const { size, modules } = encodeQr(text);
  const margin = 4;
  const scale = 4;
  const total = (size + margin * 2) * scale;
  const data = new Uint8ClampedArray(total * total * 4).fill(255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y][x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = (x + margin) * scale + dx;
          const py = (y + margin) * scale + dy;
          const idx = (py * total + px) * 4;
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
        }
      }
    }
  }
  return jsQR(data, total, total)?.data;
}

test('qr capacity table matches level M byte capacities', () => {
  assert.equal(qrByteCapacity(1), 14);
  assert.equal(qrByteCapacity(5), 84);
  assert.equal(qrByteCapacity(10), 213);
  assert.equal(qrByteCapacity(20), 666);
});

test('qr encodes and decodes otpauth URIs across versions', () => {
  const short = 'otpauth://totp/SubVault:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=SubVault';
  assert.equal(decode(short), short);
  const medium = `otpauth://totp/${'x'.repeat(120)}?secret=JBSWY3DPEHPK3PXP&issuer=SubVault&algorithm=SHA1&digits=6&period=30`;
  assert.equal(decode(medium), medium);
  const long = `otpauth://totp/${'y'.repeat(300)}?secret=JBSWY3DPEHPK3PXP&issuer=SubVault`;
  assert.equal(decode(long), long);
});

test('qr rejects payloads above capacity', () => {
  assert.throws(() => encodeQr('a'.repeat(667)), /内容过长/);
});
