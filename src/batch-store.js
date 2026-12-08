// Keeps a batch of music removals on the phone (IndexedDB) so it survives the page being closed
// or killed in the background: the list, the server's job number for every clip, and each clean
// audio as soon as it arrives. The separation itself runs on the server, so when the visitor comes
// back the page only collects what finished. Kept for two days at most (the server keeps results
// for seven).
const DB = 'madar-batch', STORE = 'kv', JOB = 'job', MAX_AGE = 2 * 86400e3;
let opening = null;
function db() {
 if (!globalThis.indexedDB) return Promise.reject(Error('no indexedDB'));
 return opening ||= new Promise((resolve, reject) => {
  const req = indexedDB.open(DB, 1);
  req.onupgradeneeded = () => req.result.createObjectStore(STORE);
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => { opening = null; reject(req.error); };
 });
}
async function run(mode, fn) {
 const d = await db();
 return new Promise((resolve, reject) => { const tx = d.transaction(STORE, mode), req = fn(tx.objectStore(STORE)); tx.oncomplete = () => resolve(req?.result); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
}
export const saveJob = job => run('readwrite', s => s.put(JSON.parse(JSON.stringify(job)), JOB)).catch(() => {});
export const saveResult = (i, blob) => run('readwrite', s => s.put(blob, 'r' + i)).catch(() => {});
export const loadResult = i => run('readonly', s => s.get('r' + i)).catch(() => null);
export async function loadJob(now = Date.now()) {
 const job = await run('readonly', s => s.get(JOB)).catch(() => null);
 if (job && now - (job.at || 0) > MAX_AGE) { await clearJob(); return null; }
 return job || null;
}
export const clearJob = () => run('readwrite', s => s.clear()).catch(() => {});

// Is there a batch still to finish or to save? (a quick check on page start)
export async function pendingJob() { const job = await loadJob(); return !!job && !job.saved; }

// The same clip picked again: matched by name and size, never by position.
export function matchFiles(items, picked) {
 const out = new Map();
 for (const [i, it] of items.entries()) { const f = picked.find(p => p.name === it.name && p.size === it.size); if (f) out.set(i, f); }
 return out;
}
