// A plain ZIP (stored, no compression: audio and video are already compressed) built from Blobs,
// so many results can be saved as one file. Names are UTF-8 (flag bit 11), so Arabic names stay
// readable. Without ZIP64, so the whole archive must stay under 4 GB.
const TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();

export function crc32(bytes, crc = 0) {
 crc = ~crc >>> 0;
 for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
 return ~crc >>> 0;
}

async function blobCrc(blob) {
 let crc = 0;
 for (let at = 0; at < blob.size; at += 8 * 1048576) crc = crc32(new Uint8Array(await blob.slice(at, at + 8 * 1048576).arrayBuffer()), crc);
 return crc;
}

function dosTime(date) {
 return {time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1), date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()};
}

// Two results with the same name would overwrite each other when unpacked: number the repeats.
export function uniqueNames(names) {
 const seen = new Map();
 return names.map(name => {
  const key = name.toLowerCase(), n = seen.get(key) || 0; seen.set(key, n + 1);
  if (!n) return name;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) + ' (' + (n + 1) + ')' + name.slice(dot) : name + ' (' + (n + 1) + ')';
 });
}

export async function zipBlobs(files, now = new Date()) {
 const enc = new TextEncoder(), parts = [], central = [], {time, date} = dosTime(now);
 let offset = 0;
 const names = uniqueNames(files.map(f => f.name));
 for (let i = 0; i < files.length; i++) {
  const blob = files[i].blob, name = enc.encode(names[i]), crc = await blobCrc(blob), size = blob.size;
  const head = new DataView(new ArrayBuffer(30));
  head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); head.setUint16(8, 0, true);
  head.setUint16(10, time, true); head.setUint16(12, date, true); head.setUint32(14, crc, true); head.setUint32(18, size, true); head.setUint32(22, size, true);
  head.setUint16(26, name.length, true); head.setUint16(28, 0, true);
  parts.push(head.buffer, name, blob);
  const dir = new DataView(new ArrayBuffer(46));
  dir.setUint32(0, 0x02014b50, true); dir.setUint16(4, 20, true); dir.setUint16(6, 20, true); dir.setUint16(8, 0x0800, true); dir.setUint16(10, 0, true);
  dir.setUint16(12, time, true); dir.setUint16(14, date, true); dir.setUint32(16, crc, true); dir.setUint32(20, size, true); dir.setUint32(24, size, true);
  dir.setUint16(28, name.length, true); dir.setUint32(42, offset, true);
  central.push(dir.buffer, name);
  offset += 30 + name.length + size;
 }
 if (offset > 0xffffffff) throw Error('النتائج أكبر من 4 GB؛ قسّمها على دفعتين');
 const dirSize = central.reduce((n, p) => n + (p.byteLength ?? p.length), 0);
 const end = new DataView(new ArrayBuffer(22));
 end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
 end.setUint32(12, dirSize, true); end.setUint32(16, offset, true);
 return new Blob([...parts, ...central, end.buffer], {type: 'application/zip'});
}
