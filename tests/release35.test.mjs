import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sendFile, receiveFile} from '../src/server-file.js';

// A fake server: stores pieces, "separates" by reversing nothing, serves ranges.
function fakeServer({failPieceOnce = -1} = {}) {
 const ups = new Map(), log = [];
 let failed = false, result = null;
 const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {'Content-Type': 'application/json'}});
 const fetchImpl = async (url, opts = {}) => {
  const u = new URL(url), path = u.pathname, method = opts.method || 'GET';
  log.push(method + ' ' + path);
  if (path === '/upload/start') { const id = 'a'.repeat(32); ups.set(id, {size: +opts.headers['X-Madar-Size'], parts: []}); return json({upload: id}); }
  let m = path.match(/^\/upload\/(\w+)\/(\d+)$/);
  if (m) { const i = +m[2]; if (i === failPieceOnce && !failed) { failed = true; return json({error: 'x'}, 502); } ups.get(m[1]).parts[i] = new Uint8Array(await opts.body.arrayBuffer()); return json({ok: true}); }
  m = path.match(/^\/upload\/(\w+)\/finish$/);
  if (m) { const up = ups.get(m[1]); const all = new Uint8Array(up.size); let at = 0; for (const p of up.parts) { all.set(p, at); at += p.length; } result = all; return json({id: 'fc-ABCDEFGHIJKL'}); }
  if (path.startsWith('/result/')) return json({state: 'done', file: true, size: result.length, kind: 'video', ext: 'mp4', in_db: -18.2, out_db: -20.1});
  if (path.endsWith('/done')) return json({ok: true});
  if (path.startsWith('/file/')) { const [, a, b] = opts.headers.Range.match(/bytes=(\d+)-(\d+)/); return new Response(result.slice(+a, +b + 1), {status: 206, headers: {'Content-Type': 'video/mp4'}}); }
  return json({}, 404);
 };
 return {fetchImpl, log};
}

test('a whole video goes up in pieces, a failed piece is sent again, and comes back byte for byte', async () => {
 const size = 40 * 1024 * 1024 + 123, bytes = new Uint8Array(size).map((_, i) => (i * 7) % 251);
 const file = new Blob([bytes]), {fetchImpl, log} = fakeServer({failPieceOnce: 1});
 const state = {}, seen = [];
 const id = await sendFile('https://x.modal.run', 't', file, {ext: 'mp4', out: 'm4a', video: 'mp4', model: 'fast'}, null, {state, fetchImpl, onProgress: p => seen.push(p)});
 assert.equal(id, 'fc-ABCDEFGHIJKL');
 assert.equal(state.sent, 3, 'three 16 MB pieces');
 assert.equal(log.filter(l => l.startsWith('PUT')).length, 4, 'the failed piece was sent once more');
 assert.equal(seen.at(-1), 1);
 const r = await receiveFile('https://x.modal.run', id, null, {fetchImpl, every: 1});
 assert.equal(r.kind, 'video'); assert.equal(r.blob.size, size);
 assert.deepEqual(new Uint8Array(await r.blob.arrayBuffer()).slice(-50), bytes.slice(-50));
 assert.match(r.removed, /نزل 1\.9 dB/);
});

test('an upload cut off by a closed page goes on from the last piece that arrived', async () => {
 const file = new Blob([new Uint8Array(33 * 1024 * 1024)]), {fetchImpl, log} = fakeServer();
 const state = {};
 const ctl = new AbortController();
 await assert.rejects(sendFile('https://x.modal.run', 't', file, {ext: 'mp4', out: 'm4a'}, ctl.signal, {state, fetchImpl, onState: s => { if (s.sent === 1) ctl.abort(); }}));
 assert.equal(state.sent, 1);
 const id = await sendFile('https://x.modal.run', 't', file, {ext: 'mp4', out: 'm4a'}, null, {state, fetchImpl});
 assert.equal(id, 'fc-ABCDEFGHIJKL');
 assert.equal(log.filter(l => l === 'POST /upload/start').length, 1, 'same upload, not a new one');
 assert.deepEqual(log.filter(l => l.startsWith('PUT')), ['PUT /upload/' + 'a'.repeat(32) + '/0', 'PUT /upload/' + 'a'.repeat(32) + '/1', 'PUT /upload/' + 'a'.repeat(32) + '/2']);
});

test('the phone no longer extracts or assembles video for the server; iPhone saves through the share sheet', () => {
 const src = readFileSync(new URL('../src/colab-tool.js', import.meta.url), 'utf8');
 assert.match(src, /const whole=isVideoName\(file\.name\)/);
 assert.match(src, /async function serverWhole\(f,plan,signal\)/);
 assert.doesNotMatch(src.slice(src.indexOf('async function runBatch'), src.indexOf('function askAgain')), /extractAudio|muxAudio/, 'batch does no media work on the phone');
 assert.match(src, /if\(iosSave\(\)\)\{const files=list\.map/);
 assert.match(src, /btn\.onclick=\(\)=>saveBlob\(r\.blob,r\.name,r\.url\)/);
 const py = readFileSync(new URL('../modal/madar_fast.py', import.meta.url), 'utf8');
 assert.match(py, /@api\.put\('\/upload\/\{upload\}\/\{index\}'\)/);
 assert.match(py, /'-c:v', 'copy'/);
 assert.match(py, /\['-tag:v', 'hvc1'\] if hevc/);
 assert.match(py, /schedule=modal\.Period\(hours=3\)/);
});

test('the batch calls the server upload, not the Drive upload of the same name', () => {
 const src = readFileSync(new URL('../src/colab-tool.js', import.meta.url), 'utf8');
 assert.match(src, /import \{sendFile as sendToServer,receiveFile\} from '\.\/server-file\.js';/);
 assert.equal((src.match(/await sendToServer\(/g) || []).length, 2);
 assert.doesNotMatch(src, /await sendFile\((it\.up|t)\.endpoint/);
});
