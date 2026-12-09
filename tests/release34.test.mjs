import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {zipBlobs, uniqueNames, crc32} from '../src/zip-store.js';

test('zip of several results: valid structure, UTF-8 Arabic names, repeated names numbered', async () => {
 assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
 const zip = await zipBlobs([{name: 'مقطع - بدون موسيقى.mp4', blob: new Blob(['abc'])}, {name: 'مقطع - بدون موسيقى.mp4', blob: new Blob(['de'])}]);
 const bytes = new Uint8Array(await zip.arrayBuffer()), view = new DataView(bytes.buffer);
 assert.equal(view.getUint32(0, true), 0x04034b50);
 assert.equal(view.getUint16(6, true) & 0x0800, 0x0800, 'names flagged as UTF-8');
 const end = bytes.length - 22;
 assert.equal(view.getUint32(end, true), 0x06054b50);
 assert.equal(view.getUint16(end + 10, true), 2);
 assert.deepEqual(uniqueNames(['a.mp4', 'A.mp4', 'a.mp4']), ['a.mp4', 'A (2).mp4', 'a (3).mp4']);
});

test('music removal: several clips at once on Modal, saved in one file, 25-minute limit, cleaner precise model', () => {
 const src = readFileSync(new URL('../src/colab-tool.js', import.meta.url), 'utf8');
 assert.match(src, /MODAL_MAX_SECONDS=25\*60,BATCH_MAX=10/);
 assert.match(src, /selectedFiles\.length>1\)\{await runBatch\(signal\);return;\}/);
 assert.match(src, /async function runBatch\(signal,resumed=null,picked=null\)/);
 assert.match(src, /await Promise\.all\(\[sender\(\),sender\(\),sender\(\),sender\(\)\]\)/);
 assert.match(src, /processedName\(it\.name,outExt,'separate'/);
 assert.match(src, /zipBlobs\(list\.map/);
 assert.match(src, /patient\?20\*60e3:30e3/);
 assert.doesNotMatch(src, /log:\(file\?\.name\|\|''\)/, 'reports carry no file names');
 const py = readFileSync(new URL('../modal/madar_fast.py', import.meta.url), 'utf8');
 assert.match(py, /STRONG = 'mel_band_roformer_kim_ft2_bleedless_unwa\.ckpt'/);
 assert.equal((py.match(/max_containers=4/g) || []).length, 2);
 const colab = readFileSync(new URL('../colab/madar_colab_runtime.py', import.meta.url), 'utf8');
 assert.match(colab, /PRECISE_MODEL = 'mel_band_roformer_kim_ft2_bleedless_unwa\.ckpt'/);
});

import {bbStart, bbStage, bbEnd, bbRecover, muxTooBig, useStore} from '../src/blackbox.js';
import {matchFiles} from '../src/batch-store.js';

function memoryStore() { const m = new Map(); return {getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k)}; }

test('black box: a page killed mid-job is reported once on the next open; a finished job is not', () => {
 useStore(memoryStore());
 const sent = [];
 bbStart({tool: 'separate', files: 1, mb: 300}, Date.now()); bbStage('تركيب الفيديو في جهازك', {videoMb: 300});
 const rec = bbRecover((kind, d) => sent.push([kind, d]));
 assert.equal(rec.stage, 'تركيب الفيديو في جهازك');
 assert.equal(sent.length, 1); assert.equal(sent[0][0], 'crash');
 assert.match(sent[0][1].message, /تركيب الفيديو/); assert.match(sent[0][1].log, /video 300 MB/);
 assert.equal(bbRecover(() => sent.push(1)), null, 'reported only once');
 assert.equal(muxTooBig(290 * 1048576), true, 'a video this big now comes back as clean audio');
 assert.equal(muxTooBig(100 * 1048576), false);
 bbStart({tool: 'separate'}); bbEnd();
 assert.equal(bbRecover(() => sent.push(1)), null); assert.equal(sent.length, 1);
});

test('batch: the same clips picked again are matched by name and size, not position', () => {
 const items = [{name: 'a.mp4', size: 10}, {name: 'b.mp4', size: 20}, {name: 'a.mp4', size: 30}];
 const m = matchFiles(items, [{name: 'b.mp4', size: 20}, {name: 'a.mp4', size: 30}, {name: 'a.mp4', size: 99}]);
 assert.deepEqual([...m.keys()].sort(), [1, 2]);
 const src = readFileSync(new URL('../src/colab-tool.js', import.meta.url), 'utf8');
 assert.match(src, /it\.call=\{endpoint:it\.up\.endpoint,id\};it\.state='sent'/, 'server job numbers are kept before waiting');
 assert.match(src, /state:it\.up,onProgress/, 'a cut-off upload resumes from the last piece');
 assert.match(src, /dropOnAbort:\(\)=>batchCancel/, 'leaving the tool does not cancel the server work');
 assert.match(src, /انرفعت كلها، تقدر تطلع من التطبيق/);
 const lf = readFileSync(new URL('../src/local-ffmpeg.js', import.meta.url), 'utf8');
 assert.match(lf, /ff\.mount\('WORKERFS'/);
 const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
 assert.match(app, /bbRecover\(report\)/); assert.match(app, /pendingJob\(\)\.then/);
});
