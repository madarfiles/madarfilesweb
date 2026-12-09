// Whole files to the music-removal server and back, in 16 MB pieces: the phone does no heavy work
// (no audio extraction, no video assembly), a slow connection never hits a request time limit, a
// failed piece is sent again on its own, and an upload cut off when the page closed can go on
// from the last piece that arrived.
const PIECE = 16 * 1024 * 1024, TRIES = 4;
const wait = ms => new Promise(r => setTimeout(r, ms));
const cancelled = () => new DOMException('Cancelled', 'AbortError');

async function retry(fn, signal, what) {
 let last;
 for (let i = 0; i < TRIES; i++) {
  if (signal?.aborted) throw cancelled();
  try { return await fn(); } catch (e) { if (signal?.aborted || e?.name === 'AbortError') throw e; if (e?.fatal) throw e; last = e; await wait(1500 * (i + 1)); }
 }
 throw Error(what + ': ' + (last?.message || last));
}
const fatal = (msg) => Object.assign(Error(msg), {fatal: true});

// `state` (kept by the caller, saved on the phone) remembers the upload number and the pieces
// already sent, so a cut-off upload resumes instead of starting again.
export async function sendFile(endpoint, ticket, file, opts, signal, {state = {}, onProgress = () => {}, onState = () => {}, fetchImpl = fetch} = {}) {
 const piece = state.piece || PIECE, count = Math.ceil(file.size / piece);
 if (!state.upload) {
  const r = await retry(async () => {
   const res = await fetchImpl(endpoint + '/upload/start', {method: 'POST', headers: {'X-Madar-Ticket': ticket, 'X-Madar-Size': String(file.size)}, signal});
   if (res.status === 403) throw fatal('TICKET'); if (res.status === 413) throw fatal('TOO_LARGE');
   if (!res.ok) throw Error('start HTTP ' + res.status); return res.json();
  }, signal, 'upload start');
  state.upload = r.upload; state.piece = piece; state.sent = 0; onState(state);
 }
 for (let i = state.sent || 0; i < count; i++) {
  const part = file.slice(i * piece, Math.min(file.size, (i + 1) * piece));
  await retry(async () => {
   const res = await fetchImpl(endpoint + '/upload/' + state.upload + '/' + i, {method: 'PUT', headers: {'Content-Type': 'application/octet-stream'}, body: part, signal});
   if (res.status === 404) throw fatal('NO_UPLOAD');
   if (!res.ok) throw Error('piece HTTP ' + res.status);
  }, signal, 'piece ' + (i + 1) + '/' + count);
  state.sent = i + 1; onState(state); onProgress(Math.min(1, (i + 1) * piece / file.size));
 }
 const done = await retry(async () => {
  const res = await fetchImpl(endpoint + '/upload/' + state.upload + '/finish', {method: 'POST', headers: {'X-Madar-Ext': opts.ext, 'X-Madar-Out': opts.out, 'X-Madar-Video': opts.video || '', ...(opts.model === 'precise' ? {'X-Madar-Model': 'precise'} : {})}, signal});
  if (res.status === 404) throw fatal('NO_UPLOAD');
  if (res.status === 409) throw fatal('INCOMPLETE');
  if (!res.ok) throw Error('finish HTTP ' + res.status); return res.json();
 }, signal, 'finish');
 return done.id;
}

// Waits for the server, then downloads the finished file in pieces. `patient` lets a call wait
// for a free card (a batch queues behind itself); otherwise a call still queued after 30 s stops.
export async function receiveFile(endpoint, id, signal, {patient = false, every = 3000, onStage = () => {}, onProgress = () => {}, dropOnAbort = () => true, fetchImpl = fetch, maxMs = 45 * 60e3} = {}) {
 const began = Date.now(), drop = () => fetchImpl(endpoint + '/cancel/' + encodeURIComponent(id), {method: 'POST', keepalive: true}).catch(() => {});
 let info = null;
 while (!info) {
  if (Date.now() - began > maxMs) throw Error('fast timeout');
  await wait(every);
  if (signal?.aborted) { if (dropOnAbort()) drop(); throw cancelled(); }
  const r = await fetchImpl(endpoint + '/result/' + encodeURIComponent(id), {signal, cache: 'no-store'}).catch(e => { if (signal?.aborted) throw e; return null; });
  if (!r) continue;
  const s = await r.json().catch(() => ({}));
  if (s.state === 'done' && s.file) { info = s; break; }
  if (s.state === 'queued') { onStage('queued'); if (Date.now() - began > (patient ? 25 * 60e3 : 30e3)) { drop(); throw Error('fast queue'); } }
  else if (s.state === 'running') onStage('running');
  if (s.state === 'error') throw Error(s.error === 'TOO_LONG' ? 'TOO_LONG' : 'fast ' + (s.error || 'FAILED'));
  if (r.status === 404) throw Error('fast EXPIRED');
 }
 onStage('download');
 const parts = [], size = info.size;
 let got = 0, type = '';
 while (got < size) {
  const end = Math.min(size, got + PIECE) - 1;
  const blob = await retry(async () => {
   const res = await fetchImpl(endpoint + '/file/' + encodeURIComponent(id), {headers: {Range: 'bytes=' + got + '-' + end}, signal, cache: 'no-store'});
   if (res.status === 404) throw fatal('GONE');
   if (!res.ok) throw Error('file HTTP ' + res.status);
   type ||= res.headers.get('Content-Type') || '';
   const b = await res.blob(); if (b.size !== end - got + 1) throw Error('short piece'); return b;
  }, signal, 'download');
  parts.push(blob); got += blob.size; onProgress(got / size);
 }
 fetchImpl(endpoint + '/file/' + encodeURIComponent(id) + '/done', {method: 'POST', keepalive: true}).catch(() => {});
 const fmt = v => Number.isFinite(v) ? v.toFixed(1) : '?';
 const removed = info.in_db != null && info.out_db != null ? 'قبل ' + fmt(info.in_db) + ' dB · بعد ' + fmt(info.out_db) + ' dB · نزل ' + fmt(info.in_db - info.out_db) + ' dB' : '';
 return {blob: new Blob(parts, {type: type || 'application/octet-stream'}), kind: info.kind, ext: info.ext, removed};
}
