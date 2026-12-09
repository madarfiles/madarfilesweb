// Video music removal without sending the whole video and without a media engine on the phone.
//
// 1. extractAAC: reads only the sound out of an MP4/MOV (the sample positions come from the
//    file's index), a few seconds and a few MB of memory even for a long video, and writes it as
//    an .aac stream (ADTS, byte for byte what ffmpeg writes) — so only the sound is uploaded.
// 2. replaceAudio: builds the finished video from the original file and the clean sound from the
//    server, without copying the picture: the result is a Blob made of slices of the original
//    file plus the clean sound and a new index. Instant, and nearly no memory.
// Anything unusual (fragmented files, sound that is not AAC, ...) throws, and the caller falls
// back to sending the whole video to the server.
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);
const fail = why => { throw Object.assign(Error('REMUX: ' + why), {remux: true}); };
const type4 = (v, at) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));

// Top-level boxes of a file (read 16 bytes at each box start).
async function topBoxes(file) {
 const out = [];
 for (let at = 0; at + 8 <= file.size;) {
  const v = new DataView(await file.slice(at, at + 16).arrayBuffer());
  let size = v.getUint32(0), head = 8;
  const type = type4(v, 4);
  if (size === 1) { size = Number(v.getBigUint64(8)); head = 16; } else if (size === 0) size = file.size - at;
  if (size < head || at + size > file.size + 8) fail('bad box ' + type);
  out.push({type, start: at, size: Math.min(size, file.size - at), head});
  at += size;
 }
 return out;
}

// Boxes inside a buffer (children of a container), with nested containers expanded.
function parse(buf, start = 0, end = buf.byteLength, base = 0) {
 const v = new DataView(buf), list = [];
 for (let at = start; at + 8 <= end;) {
  let size = v.getUint32(at), head = 8;
  const type = type4(v, at + 4);
  if (size === 1) { size = Number(v.getBigUint64(at + 8)); head = 16; } else if (size === 0) size = end - at;
  if (size < head || at + size > end) fail('bad inner box ' + type);
  const box = {type, start: at, size, head, abs: base + at};
  if (CONTAINERS.has(type)) box.kids = parse(buf, at + head, at + size, base);
  else if (type === 'stsd') box.kids = parse(buf, at + head + 8, at + size, base); // entries follow version/flags/count
  list.push(box);
  at += size;
 }
 return list;
}
const find = (list, ...path) => { let cur = list; let box; for (const t of path) { box = cur?.find(b => b.type === t); if (!box) return null; cur = box.kids; } return box; };
const findAll = (list, type, out = []) => { for (const b of list || []) { if (b.type === type) out.push(b); if (b.kids) findAll(b.kids, type, out); } return out; };

function handler(buf, trak) { const h = find(trak.kids, 'mdia', 'hdlr'); return h ? type4(new DataView(buf), h.start + h.head + 8) : ''; }

// Sample tables of one track: where every sample is and how big.
function sampleTable(buf, trak) {
 const v = new DataView(buf), stbl = find(trak.kids, 'mdia', 'minf', 'stbl');
 if (!stbl) fail('no stbl');
 const stsz = find(stbl.kids, 'stsz'), stsc = find(stbl.kids, 'stsc'), stco = find(stbl.kids, 'stco') || find(stbl.kids, 'co64');
 if (!stsz || !stsc || !stco) fail('missing tables');
 let p = stsz.start + stsz.head + 4;
 const fixed = v.getUint32(p), count = v.getUint32(p + 4); p += 8;
 const sizes = new Uint32Array(count);
 for (let i = 0; i < count; i++) sizes[i] = fixed || v.getUint32(p + i * 4);
 p = stsc.start + stsc.head + 4;
 const runs = [], nRuns = v.getUint32(p); p += 4;
 for (let i = 0; i < nRuns; i++) runs.push([v.getUint32(p + i * 12), v.getUint32(p + i * 12 + 4)]);
 p = stco.start + stco.head + 4;
 const big = stco.type === 'co64', nChunks = v.getUint32(p); p += 4;
 const chunks = new Array(nChunks);
 for (let i = 0; i < nChunks; i++) chunks[i] = big ? Number(v.getBigUint64(p + i * 8)) : v.getUint32(p + i * 4);
 // [offset, size] of every sample, chunk by chunk
 const samples = [];
 let s = 0;
 for (let c = 0; c < nChunks && s < count; c++) {
  let per = 0; for (const [first, n] of runs) { if (first <= c + 1) per = n; else break; }
  let at = chunks[c];
  for (let k = 0; k < per && s < count; k++) { samples.push([at, sizes[s]]); at += sizes[s]; s++; }
 }
 if (s !== count) fail('table mismatch');
 return {samples, stco, big};
}

// AudioSpecificConfig from esds: object type, frequency index, channels.
function aacConfig(buf, trak) {
 const stsd = find(trak.kids, 'mdia', 'minf', 'stbl', 'stsd');
 const entry = stsd?.kids?.[0];
 if (!entry || entry.type !== 'mp4a') fail('sound is not AAC (' + (entry?.type || '?') + ')');
 const bytes = new Uint8Array(buf, entry.start, entry.size);
 // find the DecoderSpecificInfo tag (0x05) inside esds
 const esdsAt = (() => { for (let i = 0; i + 4 < bytes.length; i++) if (bytes[i] === 0x65 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x64 && bytes[i + 3] === 0x73) return i + 8; return -1; })();
 if (esdsAt < 0) fail('no esds');
 for (let i = esdsAt; i + 2 < bytes.length; i++) {
  if (bytes[i] !== 0x05) continue;
  let j = i + 1, len = 0;
  for (let k = 0; k < 4; k++) { const b = bytes[j++]; len = (len << 7) | (b & 0x7f); if (!(b & 0x80)) break; }
  if (len < 2 || j + 2 > bytes.length) continue;
  const aot = bytes[j] >> 3, freq = ((bytes[j] & 7) << 1) | (bytes[j + 1] >> 7), ch = (bytes[j + 1] >> 3) & 15;
  if (aot < 1 || aot > 4 || freq > 12 || ch < 1 || ch > 7) fail('unusual AAC (' + aot + '/' + freq + '/' + ch + ')');
  return {aot, freq, ch};
 }
 fail('no AAC config');
}

async function readMoov(file) {
 const boxes = await topBoxes(file);
 const moov = boxes.find(b => b.type === 'moov');
 if (!moov) fail('no moov');
 if (boxes.some(b => b.type === 'moof')) fail('fragmented');
 const buf = await file.slice(moov.start, moov.start + moov.size).arrayBuffer();
 const tree = parse(buf, moov.head, moov.size);
 if (find(tree, 'mvex')) fail('fragmented');
 return {boxes, moov, buf, tree};
}

// The sound of a video as an .aac file (ADTS).
export async function extractAAC(file, onProgress = () => {}) {
 const {buf, tree} = await readMoov(file);
 const traks = tree.filter(b => b.type === 'trak'), audio = traks.find(t => handler(buf, t) === 'soun');
 if (!audio) fail('no sound');
 const {aot, freq, ch} = aacConfig(buf, audio), {samples} = sampleTable(buf, audio);
 // Where each frame goes in the output (in play order), then one sequential pass over the file:
 // phones may read a picked file only from the start (every jump re-reads what came before), so
 // the file is streamed once and the sound frames are taken as they pass.
 const at = new Float64Array(samples.length);
 let total = 0;
 for (let i = 0; i < samples.length; i++) { at[i] = total; total += samples[i][1] + 7; }
 const out = new Uint8Array(total);
 for (let i = 0; i < samples.length; i++) {
  const w = at[i], len = samples[i][1] + 7;
  out[w] = 0xff; out[w + 1] = 0xf1; out[w + 2] = ((aot - 1) << 6) | (freq << 2) | (ch >> 2);
  out[w + 3] = ((ch & 3) << 6) | (len >> 11); out[w + 4] = (len >> 3) & 0xff; out[w + 5] = ((len & 7) << 5) | 0x1f; out[w + 6] = 0xfc;
 }
 const order = Array.from(samples.keys()).sort((x, y) => samples[x][0] - samples[y][0]);
 const first = samples[order[0]][0];
 let last = 0; for (const [o, n] of samples) if (o + n > last) last = o + n; // no spread: Safari limits arguments
 const reader = file.slice(first, last).stream().getReader();
 let pos = first, k = 0;
 try {
  while (k < order.length) {
   const {value, done} = await reader.read();
   if (done) break;
   const end = pos + value.length;
   // copy every frame (or the part of it) that lies in this block
   for (let q = k; q < order.length; q++) {
    const i = order[q], [off, size] = samples[i];
    if (off >= end) break;
    const from = Math.max(off, pos), to = Math.min(off + size, end);
    if (to > from) out.set(value.subarray(from - pos, to - pos), at[i] + 7 + (from - off));
   }
   while (k < order.length && samples[order[k]][0] + samples[order[k]][1] <= end) k++;
   pos = end; onProgress((pos - first) / (last - first));
  }
 } finally { reader.cancel().catch(() => {}); }
 if (k < order.length) fail('file ended early');
 return new File([out], 'sound.aac', {type: 'audio/aac'});
}

function timescaleOf(buf, mdhdOrMvhd) { const v = new DataView(buf), at = mdhdOrMvhd.start + mdhdOrMvhd.head; return v.getUint8(at) === 1 ? [v.getUint32(at + 20), Number(v.getBigUint64(at + 24))] : [v.getUint32(at + 12), v.getUint32(at + 16)]; }

// Rewrite chunk offsets inside a copied box buffer.
function shiftOffsets(copy, list, map) {
 const v = new DataView(copy);
 for (const b of findAll(list, 'stco').concat(findAll(list, 'co64'))) {
  let p = b.start + b.head + 4; const n = v.getUint32(p); p += 4;
  for (let i = 0; i < n; i++) {
   if (b.type === 'co64') { const at = p + i * 8; v.setBigUint64(at, BigInt(map(Number(v.getBigUint64(at))))); }
   else { const at = p + i * 4, nv = map(v.getUint32(at)); if (nv > 0xffffffff) fail('offset over 4 GB'); v.setUint32(at, nv); }
  }
 }
}

// The original video with its sound replaced by `clean` (an .m4a from the server).
export async function replaceAudio(video, clean) {
 const orig = await readMoov(video);
 const traks = orig.tree.filter(b => b.type === 'trak');
 const audioTraks = traks.filter(t => handler(orig.buf, t) === 'soun');
 if (!audioTraks.length) fail('no sound to replace');
 const mdats = orig.boxes.filter(b => b.type === 'mdat');
 if (!mdats.length) fail('no mdat');
 const cleanBuf = await clean.arrayBuffer();
 const cTop = (() => { const v = new DataView(cleanBuf), out = []; for (let at = 0; at + 8 <= cleanBuf.byteLength;) { let size = v.getUint32(at), head = 8; const type = type4(v, at + 4); if (size === 1) { size = Number(v.getBigUint64(at + 8)); head = 16; } else if (size === 0) size = cleanBuf.byteLength - at; out.push({type, start: at, size, head}); at += size; } return out; })();
 const cMoov = cTop.find(b => b.type === 'moov'), cMdats = cTop.filter(b => b.type === 'mdat');
 if (!cMoov || cMdats.length !== 1) fail('clean sound layout');
 const cTree = parse(cleanBuf, cMoov.start + cMoov.head, cMoov.start + cMoov.size);
 const cTrak = cTree.find(b => b.type === 'trak' && handler(cleanBuf, b) === 'soun');
 if (!cTrak) fail('clean sound has no track');
 const [origTs] = timescaleOf(orig.buf, find(orig.tree, 'mvhd')), [cleanTs] = timescaleOf(cleanBuf, find(cTree, 'mvhd'));
 const audioId = new DataView(orig.buf).getUint32(find(audioTraks[0].kids, 'tkhd').start + find(audioTraks[0].kids, 'tkhd').head + (new DataView(orig.buf).getUint8(find(audioTraks[0].kids, 'tkhd').start + find(audioTraks[0].kids, 'tkhd').head) === 1 ? 20 : 12));
 // New audio trak: the clean one, with the old track number, durations in the video's movie time.
 const aCopy = cleanBuf.slice(cTrak.start, cTrak.start + cTrak.size), aTree = parse(aCopy, 8, aCopy.byteLength);
 {
  const v = new DataView(aCopy), tkhd = find(aTree, 'tkhd'), at = tkhd.start + tkhd.head, v1 = v.getUint8(at) === 1;
  v.setUint32(at + (v1 ? 20 : 12), audioId);
  const rescale = d => Math.round(d * origTs / cleanTs);
  if (v1) v.setBigUint64(at + 28, BigInt(rescale(Number(v.getBigUint64(at + 28))))); else v.setUint32(at + 20, rescale(v.getUint32(at + 20)));
  const elst = find(aTree, 'edts', 'elst');
  if (elst) { let p = elst.start + elst.head; const e1 = v.getUint8(p) === 1, n = v.getUint32(p + 4); p += 8; for (let i = 0; i < n; i++, p += e1 ? 20 : 12) { if (e1) v.setBigUint64(p, BigInt(rescale(Number(v.getBigUint64(p))))); else v.setUint32(p, rescale(v.getUint32(p))); } }
 }
 // Layout: ftyp, moov, one mdat = [every original mdat payload][clean sound payload]
 const ftypBox = orig.boxes.find(b => b.type === 'ftyp');
 const ftyp = ftypBox ? new Uint8Array(await video.slice(ftypBox.start, ftypBox.start + ftypBox.size).arrayBuffer()) : new Uint8Array(0);
 const pieces = mdats.map(m => ({from: m.start + m.head, to: m.start + m.size}));
 const kept = [], skipAudio = new Set(audioTraks);
 for (const b of orig.tree) {
  if (b.type === 'trak' && skipAudio.has(b)) { if (b === audioTraks[0]) kept.push({audio: true}); continue; }
  kept.push({box: b});
 }
 const moovSize = 8 + kept.reduce((n, k) => n + (k.audio ? aCopy.byteLength : k.box.size), 0);
 const mdatHead = 16, payloadStart = ftyp.length + moovSize + mdatHead;
 const placed = []; let at = payloadStart; for (const p of pieces) { placed.push(at); at += p.to - p.from; }
 const cleanPayload = cMdats[0], audioStart = at;
 const mapVideo = off => { for (let i = 0; i < pieces.length; i++) if (off >= pieces[i].from && off < pieces[i].to) return placed[i] + off - pieces[i].from; fail('chunk outside mdat'); };
 const moov = new Uint8Array(moovSize); new DataView(moov.buffer).setUint32(0, moovSize); moov.set([0x6d, 0x6f, 0x6f, 0x76], 4);
 let w = 8;
 for (const k of kept) {
  if (k.audio) {
   const copy = aCopy.slice(0); shiftOffsets(copy, parse(copy, 8, copy.byteLength), off => audioStart + off - (cleanPayload.start + cleanPayload.head));
   moov.set(new Uint8Array(copy), w); w += copy.byteLength; continue;
  }
  const copy = orig.buf.slice(k.box.start, k.box.start + k.box.size);
  if (k.box.type === 'trak') shiftOffsets(copy, parse(copy, 8, copy.byteLength), mapVideo);
  moov.set(new Uint8Array(copy), w); w += copy.byteLength;
 }
 const total = at + (cleanPayload.size - cleanPayload.head) - (ftyp.length + moovSize);
 const head = new DataView(new ArrayBuffer(16)); head.setUint32(0, 1); head.setUint32(4, 0x6d646174); head.setBigUint64(8, BigInt(total));
 const parts = [ftyp, moov, head.buffer, ...pieces.map(p => video.slice(p.from, p.to)), new Uint8Array(cleanBuf, cleanPayload.start + cleanPayload.head, cleanPayload.size - cleanPayload.head)];
 const ext = (video.name || '').split('.').pop().toLowerCase();
 return new Blob(parts, {type: ext === 'mov' ? 'video/quicktime' : 'video/mp4'});
}

export const remuxable = name => /\.(mp4|m4v|mov)$/i.test(name || '');
