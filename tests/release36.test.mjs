import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {extractAAC, replaceAudio} from '../src/mp4-remux.js';

const fx = n => readFileSync(new URL('./fixtures/' + n, import.meta.url));

test('the sound of a video is read straight from the file, byte for byte what ffmpeg writes', async () => {
 const aac = await extractAAC(new File([fx('tiny.mp4')], 'tiny.mp4'));
 assert.deepEqual(new Uint8Array(await aac.arrayBuffer()), new Uint8Array(fx('tiny.aac')));
});

test('the clean sound is put back on the original video without copying the picture', async () => {
 const video = new File([fx('tiny.mp4')], 'tiny.mp4'), clean = new File([fx('tiny-clean.m4a')], 'c.m4a');
 const out = new Uint8Array(await (await replaceAudio(video, clean)).arrayBuffer());
 const v = new DataView(out.buffer), type = at => String.fromCharCode(...out.slice(at + 4, at + 8));
 const boxes = []; for (let at = 0; at < out.length;) { let size = v.getUint32(at); if (size === 1) size = Number(v.getBigUint64(at + 8)); boxes.push(type(at)); at += size; }
 assert.deepEqual(boxes, ['ftyp', 'moov', 'mdat'], 'index first, so it plays while loading');
 // the whole clean sound is inside, and the original picture bytes are inside unchanged
 const hay = Buffer.from(out), cleanBytes = fx('tiny-clean.m4a'), orig = fx('tiny.mp4');
 const mdat = (buf) => { const d = new DataView(buf.buffer, buf.byteOffset); for (let at = 0; at < buf.length;) { const s = d.getUint32(at); if (String.fromCharCode(...buf.slice(at + 4, at + 8)) === 'mdat') return buf.subarray(at + 8, at + s); at += s; } };
 assert.ok(hay.includes(Buffer.from(mdat(cleanBytes))), 'clean sound present');
 assert.ok(hay.includes(Buffer.from(mdat(orig))), 'original media data present as is');
});

test('a file that is not MP4/MOV is refused so the caller sends the whole video', async () => {
 await assert.rejects(extractAAC(new File([new Uint8Array(1000)], 'x.mp4')), /REMUX/);
});

test('the sound is read in a few big reads, not thousands of small ones (phones read picked files slowly)', async () => {
 let reads = 0;
 class Counted extends File { slice(a, b) { reads++; return super.slice(a, b); } }
 await extractAAC(new Counted([fx('tiny.mp4')], 'tiny.mp4'));
 assert.ok(reads <= 8, 'reads: ' + reads);
});

test('the finished video never depends on the picked file staying readable (iPhone removes it)', () => {
 const src = readFileSync(new URL('../src/colab-tool.js', import.meta.url), 'utf8');
 assert.doesNotMatch(src, /replaceAudio\([^)]*lazy/);
 assert.match(src, /whole video \('\+\(it\.lightWhy/, 'the report says why a video went up whole');
});
