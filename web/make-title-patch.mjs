// Builds docs/patches/files/Scene/UI/Title_U.szs: the US title screen with "Press the X Button"
// (X is the keyboard key for the Wii A button) instead of "Press the A Button".
//   node web/make-title-patch.mjs docs/gamedata/game-data-core.tar
// The result must be exactly the original's size (the streaming download and archive index depend
// on it), so the archive is recompressed with a Yaz0 encoder that beats the original and padded
// with zeros (Yaz0 decoders stop at the size in the header).
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'files/Scene/UI/Title_U.szs';
const tarPath = process.argv[2] || 'docs/gamedata/game-data-core.tar';
const docs = path.resolve(import.meta.dirname, '..', 'docs');

function yaz0Decode(src) {
  const size = src.readUInt32BE(4), dst = Buffer.alloc(size);
  let s = 16, d = 0;
  while (d < size) {
    const head = src[s++];
    for (let bit = 7; bit >= 0 && d < size; bit--) {
      if (head & (1 << bit)) { dst[d++] = src[s++]; continue; }
      const b1 = src[s++], b2 = src[s++], dist = ((b1 & 15) << 8 | b2) + 1;
      const n = b1 >> 4 ? (b1 >> 4) + 2 : src[s++] + 0x12;
      for (let i = 0; i < n; i++, d++) dst[d] = dst[d - dist];
    }
  }
  return dst;
}

// Hash chains over the full 4 KB window, one-step lazy matching.
function yaz0Encode(data) {
  const n = data.length, out = Buffer.alloc(16 + n + Math.ceil(n / 8) + 16);
  out.write('Yaz0', 0, 'ascii'); out.writeUInt32BE(n, 4);
  const head = new Int32Array(1 << 16).fill(-1), prev = new Int32Array(n).fill(-1);
  const h3 = (i) => ((data[i] << 8) ^ (data[i + 1] << 4) ^ data[i + 2]) & 0xffff;
  let inserted = 0;
  const find = (i) => {
    if (i + 3 > n) return [0, 0];
    for (; inserted < i && inserted + 2 < n; inserted++) { const h = h3(inserted); prev[inserted] = head[h]; head[h] = inserted; }
    let best = 0, bestPos = 0, c = head[h3(i)], tries = 0;
    const max = Math.min(0x111, n - i);
    while (c >= 0 && i - c <= 0x1000 && tries++ < 4096) {
      if (data[c + best] === data[i + best]) {
        let l = 0; while (l < max && data[c + l] === data[i + l]) l++;
        if (l > best) { best = l; bestPos = c; if (l === max) break; }
      }
      c = prev[c];
    }
    return best >= 3 ? [best, bestPos] : [0, 0];
  };
  let i = 0, o = 16, flagPos = 0, bit = 8;
  const flag = (lit) => { if (bit === 8) { flagPos = o++; out[flagPos] = 0; bit = 0; } if (lit) out[flagPos] |= 0x80 >> bit; bit++; };
  while (i < n) {
    let [len, pos] = find(i);
    if (len && find(i + 1)[0] > len + 1) len = 0;
    if (!len) { flag(true); out[o++] = data[i++]; continue; }
    flag(false);
    const dist = i - pos - 1;
    if (len < 0x12) { out[o++] = ((len - 2) << 4) | (dist >> 8); out[o++] = dist & 0xff; }
    else { out[o++] = dist >> 8; out[o++] = dist & 0xff; out[o++] = len - 0x12; }
    i += len;
  }
  return out.subarray(0, o);
}

function u8Find(buf, want) {
  const root = buf.readUInt32BE(4), count = buf.readUInt32BE(root + 8), strBase = root + count * 12;
  const name = (off) => { let e = strBase + off; while (buf[e]) e++; return buf.toString('latin1', strBase + off, e); };
  for (let i = 1; i < count; i++) {
    const n = root + i * 12;
    if (buf[n] === 0 && name(buf.readUInt32BE(n) & 0xffffff) === want) return { offset: buf.readUInt32BE(n + 4), size: buf.readUInt32BE(n + 8) };
  }
  throw new Error(want + ' not found');
}

const index = JSON.parse(fs.readFileSync(path.join(docs, 'game-data-core.tar.index.json'), 'utf8'));
const [, off, size] = index.files.find((f) => f[0] === FILE);
const orig = Buffer.alloc(size);
const fd = fs.openSync(tarPath, 'r'); fs.readSync(fd, orig, 0, size, off); fs.closeSync(fd);

const data = yaz0Decode(orig);
const bmg = u8Find(data, 'Menu.bmg');
const text = Buffer.from(data.subarray(bmg.offset, bmg.offset + bmg.size)); text.swap16();
// The title prompt is the "Press the A Button" message that follows "Records".
const t = text.toString('utf16le');
const at = t.indexOf('Press the A Button', t.indexOf('Records\u0000'));
const pos = bmg.offset + (at + 10) * 2 + 1; // low byte of the UTF-16BE 'A'
if (at < 0 || data[pos] !== 0x41) throw new Error('title prompt not found');
data[pos] = 0x58; // 'X'

const enc = yaz0Encode(data);
if (Buffer.compare(yaz0Decode(enc), data) !== 0) throw new Error('encoder round trip failed');
if (enc.length > size) throw new Error(`recompressed ${enc.length} bytes > original ${size}`);
const out = Buffer.alloc(size); enc.copy(out);
const dest = path.join(docs, 'patches', FILE);
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, out);
console.log(`wrote ${dest} (${enc.length} bytes compressed, padded to ${size})`);
