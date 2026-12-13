// Patches the Emscripten output (docs/play/WiiCompiled*.js) so the game can run while its data is
// still downloading. Idempotent: re-run after every engine rebuild.
//   node web/patch-streaming.mjs
//
// How it works: before the engine reads bytes from a game file in OPFS, it asks the download worker
// (docs/dl-worker.js) over a BroadcastChannel for exactly that byte range. The worker answers at
// once if those bytes are already on disk, or fetches them first with top priority. While no stream
// is in progress (WiiCompiled/.mkw-stream absent) the hook is a no-op.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARK = '/*mkw-stream v1*/';
const RUNTIME = MARK + `var mkwStream=(()=>{
const files=new Map();let active=null,ch=null,seq=0;const waits=new Map();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function isActive(){if(active!==null)return active;active=(async()=>{try{const root=await navigator.storage.getDirectory();const wc=await root.getDirectoryHandle("WiiCompiled");await wc.getFileHandle(".mkw-stream");ch=new BroadcastChannel("mkw-stream");ch.onmessage=e=>{const d=e.data;if(d.type==="have"){const w=waits.get(d.id);if(w){waits.delete(d.id);w(d)}}else if(d.type==="all"){active=false;for(const w of waits.values())w({fileDone:true});waits.clear()}};return true}catch{return false}})();return active}
async function getFile(fh){for(let i=0;;i++){try{return await fh.getFile()}catch(e){if(i>=200)throw e;await sleep(10)}}}
return{getFile,
track(id,fh){files.set(id,{fh,path:null,full:false})},
async ensure(id,pos,len){const f=files.get(id);if(!f||f.full)return;if(!(await isActive())){f.full=true;return}
if(f.path===null){try{const p=await(await navigator.storage.getDirectory()).resolve(f.fh);f.path=p?p.join("/"):""}catch{f.path=""}}
if(!f.path.startsWith("WiiCompiled/dvd/")){f.full=true;return}
const id2=Math.random().toString(36).slice(2)+(++seq);
const d=await new Promise(res=>{waits.set(id2,res);ch.postMessage({type:"need",id:id2,path:f.path.slice(16),start:pos,end:pos+len});setTimeout(()=>{if(waits.delete(id2))res({})},180000)});
wasmfsOPFSBlobs.allocated[id]=await getFile(f.fh);if(d.fileDone)f.full=true},
async read(id,pos,len){for(let i=0;;i++){try{return await wasmfsOPFSBlobs.get(id).slice(pos,pos+len).arrayBuffer()}catch(e){const f=files.get(id);if(!f||i>=100)throw e;await sleep(10);wasmfsOPFSBlobs.allocated[id]=await getFile(f.fh)}}}};
})();`;

const EDITS = [
  ['let blob=await fileHandle.getFile();blobID=wasmfsOPFSBlobs.allocate(blob)',
   'let blob=await mkwStream.getFile(fileHandle);blobID=wasmfsOPFSBlobs.allocate(blob);mkwStream.track(blobID,fileHandle)'],
  ['size=(await fileHandle.getFile()).size',
   'size=(await mkwStream.getFile(fileHandle)).size'],
  ['let blob=wasmfsOPFSBlobs.get(blobID);let slice=blob.slice(pos,pos+len);let nread=0;try{let buf=await slice.arrayBuffer();',
   'let nread=0;try{await mkwStream.ensure(blobID,pos,len);let buf=await mkwStream.read(blobID,pos,len);'],
];

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'play');
for (const name of ['WiiCompiled.js', 'WiiCompiled-safe.js']) {
  const file = path.join(dir, name);
  let src = fs.readFileSync(file, 'utf8');
  if (src.startsWith(MARK)) { console.log(name + ': already patched'); continue; }
  for (const [from, to] of EDITS) {
    const n = src.split(from).length - 1;
    if (n !== 1) throw new Error(`${name}: expected 1 match, found ${n}: ${from.slice(0, 60)}…`);
    src = src.replace(from, to);
  }
  fs.writeFileSync(file, RUNTIME + src);
  console.log(name + ': patched');
}
