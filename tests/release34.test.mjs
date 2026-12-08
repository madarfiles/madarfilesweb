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
 assert.match(src, /async function runBatch\(signal\)/);
 assert.match(src, /await Promise\.all\(\[worker\(\),worker\(\),worker\(\),worker\(\)\]\)/);
 assert.match(src, /processedName\(r\.f\.name,outExt,'separate'/);
 assert.match(src, /zipBlobs\(ready\)/);
 assert.match(src, /patient\?20\*60e3:30e3/);
 assert.doesNotMatch(src, /log:\(file\?\.name\|\|''\)/, 'reports carry no file names');
 const py = readFileSync(new URL('../modal/madar_fast.py', import.meta.url), 'utf8');
 assert.match(py, /STRONG = 'mel_band_roformer_kim_ft2_bleedless_unwa\.ckpt'/);
 assert.equal((py.match(/max_containers=4/g) || []).length, 2);
 const colab = readFileSync(new URL('../colab/madar_colab_runtime.py', import.meta.url), 'utf8');
 assert.match(colab, /PRECISE_MODEL = 'mel_band_roformer_kim_ft2_bleedless_unwa\.ckpt'/);
});
