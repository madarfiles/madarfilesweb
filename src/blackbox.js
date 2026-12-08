// The "black box": while a long job runs, the page writes down which step it is in. If the browser
// kills the page (out of memory, or a tab killed in the background), nothing can be sent at that
// moment; the next time the site opens it finds the note and sends one report saying where it
// stopped. A normal close or a finished job leaves no note. Only technical details are kept: the
// tool, the step, sizes and whether the page was in the background; no file names.
const KEY = 'madar-blackbox', MUX_KEY = 'madar-mux-limit', MAX_AGE = 6 * 3600e3;
let store = (() => { try { return globalThis.localStorage; } catch { return null; } })();
const read = () => { try { return JSON.parse(store?.getItem(KEY) || 'null'); } catch { return null; } };
const write = v => { try { store?.setItem(KEY, JSON.stringify(v)); } catch {} };

export function bbStart(info = {}, now = Date.now()) { write({...info, stage: 'البداية', at: now, hidden: !!globalThis.document?.hidden}); }
export function bbStage(stage, extra = {}) { const v = read(); if (v) write({...v, ...extra, stage: String(stage).slice(0, 60), stageAt: Date.now()}); }
export function bbEnd() { try { store?.removeItem(KEY); } catch {} }

// Mark whether the page was out of sight, so a page killed in the background is told apart from
// one that ran out of memory on screen. A deliberate close (pagehide that is not kept in the
// back-forward cache) is not a crash.
export function bbWatch(target = globalThis) {
 target.document?.addEventListener?.('visibilitychange', () => { const v = read(); if (v) write({...v, hidden: target.document.hidden || v.hidden, ...(target.document.hidden ? {hiddenAt: Date.now()} : {})}); });
 target.addEventListener?.('pagehide', e => { if (!e.persisted) { const v = read(); if (v) write({...v, closed: true}); } });
}

// On the next open: one report about the page that stopped mid-job, then forget the note.
export function bbRecover(send, now = Date.now()) {
 const v = read(); bbEnd();
 if (!v || v.closed || now - (v.at || 0) > MAX_AGE) return null;
 const where = v.hidden ? 'والصفحة بالخلفية' : 'والصفحة ظاهرة';
 send('crash', {tool: v.tool || '', message: 'الصفحة انقفلت فجأة أثناء: ' + v.stage + ' · ' + where,
  log: ['files ' + (v.files || 1), v.mb ? v.mb + ' MB' : '', v.videoMb ? 'video ' + v.videoMb + ' MB' : '', v.model || '', 'after ' + Math.round(((v.stageAt || v.at) - v.at) / 1000) + 's'].filter(Boolean).join(' · ')});
 // Assembling the video on the phone ran out of memory: from now on, videos this big come back
 // as clean audio instead of trying again (and stopping again).
 if (/تركيب/.test(v.stage) && v.videoMb && !v.hidden) try { store?.setItem(MUX_KEY, String(Math.max(20, Math.floor(v.videoMb * 0.9)))); } catch {}
 return v;
}

export function muxTooBig(bytes) { const mb = Number((() => { try { return store?.getItem(MUX_KEY); } catch { return null; } })()); return mb > 0 && bytes / 1048576 >= mb; }

export function useStore(s) { store = s; }
