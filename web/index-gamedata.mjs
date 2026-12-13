// Builds docs/<archive>.index.json: where each file lives inside a game-data tar, so the
// browser can fetch single files with HTTP Range requests and the game can start before
// the whole archive is down. Re-run whenever the release tar changes:
//   node web/index-gamedata.mjs docs/gamedata/game-data-core.tar
import fs from 'node:fs';
import path from 'node:path';

const tarPath = process.argv[2];
if (!tarPath) { console.error('usage: node web/index-gamedata.mjs <archive.tar>'); process.exit(1); }
const fd = fs.openSync(tarPath, 'r');
const total = fs.fstatSync(fd).size;
const h = Buffer.alloc(512);
const str = (s, e) => h.toString('utf8', s, e).replace(/\0.*$/s, '');
const files = [];
let pos = 0, longName = null, paxPath = null;

while (pos + 512 <= total) {
  fs.readSync(fd, h, 0, 512, pos);
  if (h.every((b) => b === 0)) break;
  const size = parseInt(str(124, 136).trim(), 8) || 0;
  const type = h[156];
  const data = pos + 512;
  const padded = Math.ceil(size / 512) * 512;
  const prefix = str(345, 500);
  let name = prefix ? prefix + '/' + str(0, 100) : str(0, 100);
  if (type === 0x4c || type === 0x78) {
    const b = Buffer.alloc(size); fs.readSync(fd, b, 0, size, data);
    if (type === 0x4c) longName = b.toString('utf8').replace(/\0.*$/s, '');
    else { const m = /\d+ path=([^\n]*)\n/.exec(b.toString('utf8')); if (m) paxPath = m[1]; }
  } else if (type === 0 || type === 0x30) {
    name = (paxPath || longName || name).replace(/^\.\//, '');
    longName = paxPath = null;
    if (name && !name.endsWith('/')) files.push([name, data, size]);
  } else { longName = paxPath = null; }
  pos = data + padded;
}

const out = path.join(path.dirname(tarPath), '..', path.basename(tarPath) + '.index.json');
fs.writeFileSync(out, JSON.stringify({ archive: path.basename(tarPath), size: total, files }));
console.log(`${files.length} files, ${(files.reduce((s, f) => s + f[2], 0) / 1048576).toFixed(0)} MB -> ${out}`);
