import {MEDIA_INPUTS,AUDIO_OUTPUTS,VIDEO_OUTPUTS,MEDIA_MIME} from './media-formats.js';
import {pickerAccept,requireAccepted,mountFilePicker} from './file-picker.js';
import {mountResizePreview} from './resize-preview.js';
import {processedName,sourceName} from './output-names.js';
import {mountCaptionEditor} from './caption-editor.js';
import {cuesFrom} from './extra-core.js';
import {userProgress,userFailure} from './ui-messages.js';
import {createEta} from './progress-eta.js';
import {renderResultPreview} from './result-preview.js';
import {ToolSessions,evictionCandidates} from './tool-sessions.js';
import {nameOverlay,requestedName} from './name-design.js';
import {validateCloudConfig,cloudCatalog} from './cloud-catalog.js';
import {mountNextSteps} from './next-steps.js';
import {report} from './error-report.js';
import {downloadParts,driveUpload,driveFetchPart,driveDelete,driveCacheList,driveCacheClear,DRIVE_CACHE_CAP,sizeLabel} from './colab-transfer.js';
import {isVideoName,extractAudio,muxAudio,decodePCM,encodePCM} from './local-ffmpeg.js';
import {zipBlobs} from './zip-store.js';
import {saveBlob} from './save-file.js';
import {bbStart,bbStage,bbEnd,muxTooBig} from './blackbox.js';
import {saveJob,loadJob,clearJob,matchFiles} from './batch-store.js';
import {sendFile as sendToServer,receiveFile} from './server-file.js';
import {extractAAC,replaceAudio} from './mp4-remux.js';
import {deviceSupport,markedSlow,markSlow,modelSaved,prepareSeparator,separateOnDevice,releaseSeparator,markRunning,clearRunning,takeCrash,DEVICE_MAX_SECONDS} from './device-separate.js';
import {clipRange,downloadURL,memoryProfile} from './colab-core.js';
// Length of an audio/video file from its own metadata (0 when the browser cannot tell).
function mediaSeconds(f){return new Promise(done=>{if(!f||!/^(audio|video)\//.test(f.type||'')&&!/\.(mp4|mov|mkv|webm|m4a|mp3|wav|aac|ogg|opus|flac)$/i.test(f.name||'')){done(0);return;}let u='';const m=document.createElement(/^audio\//.test(f.type)?'audio':'video');const end=v=>{clearTimeout(timer);m.removeAttribute('src');try{m.load();}catch{}if(u)URL.revokeObjectURL(u);done(Number.isFinite(v)&&v>0?v:0);};const timer=setTimeout(()=>end(0),6000);m.preload='metadata';m.onloadedmetadata=()=>end(m.duration);m.onerror=()=>end(0);try{u=URL.createObjectURL(f);m.src=u;}catch{end(0);}});}
const CLIENT='186468726329-rr3ehnmr9grubdhftbjdos2od25jv4j0.apps.googleusercontent.com',COLAB_SCOPE='https://www.googleapis.com/auth/colaboratory',DRIVE_SCOPE='https://www.googleapis.com/auth/drive.appdata',SCOPE=COLAB_SCOPE+' '+DRIVE_SCOPE;
const PART=2*1048576,KEY='madar-colab-web-session'
// Files that already sit in the user's Drive (a download's result): the next tool reuses that
// copy instead of uploading the same bytes again. One use each, and only for a few hours.
const driveReady=new Map();const readyKey=f=>f&&f.name+'|'+f.size+'|'+f.lastModified;
const takeReady=f=>{const k=readyKey(f),v=driveReady.get(k);driveReady.delete(k);return v&&v.expires>Date.now()?v:null;};
const hexBytes=h=>Uint8Array.from(h.match(/../g),x=>parseInt(x,16));;
let grant='',expires=0,gisPromise,driveGranted=false;
// A Google token lasts one hour. Long 4K jobs ran past it and the page lost the job, so every start
// (a click, where Google allows its pop-up) renews a token with under 40 minutes left, silently
// when the account already agreed. iPhone keeps the full-page sign-in for expired tokens only.
let tokenClient=null,refreshWaiter=null;
function freshGrant(minutesLeft=40){if(!tokenClient||isIOS()||!grant||expires-Date.now()>minutesLeft*60000)return Promise.resolve();return new Promise((resolve,reject)=>{refreshWaiter={resolve,reject};try{tokenClient.requestAccessToken({prompt:''});}catch(e){refreshWaiter=null;resolve();}});}
// The Google token is shared by every tool in this tab (connect once), and survives the
// full-page sign-in used on iPhone (Safari blocks Google's pop-up window there).
const TOKEN_KEY='madar-google-token';
function keepToken(){try{if(grant)sessionStorage.setItem(TOKEN_KEY,JSON.stringify({token:grant,expires,drive:driveGranted}));else sessionStorage.removeItem(TOKEN_KEY);}catch{}}
try{const saved=JSON.parse(sessionStorage.getItem(TOKEN_KEY)||'null');if(saved&&typeof saved.token==='string'&&saved.expires>Date.now()+60000){grant=saved.token;expires=saved.expires;driveGranted=!!saved.drive;}}catch{}
// A visitor who connected before gets one tap next time: no account picker and no consent page
// (Google already has the agreement). Only this yes/no mark is kept on the device, never a token.
const KNOWN_KEY='madar-google-known';
const knownVisitor=()=>{try{return localStorage.getItem(KNOWN_KEY)==='1';}catch{return false;}};
const HINT_KEY='madar-google-hint';
const rememberVisitor=on=>{try{if(on)localStorage.setItem(KNOWN_KEY,'1');else{localStorage.removeItem(KNOWN_KEY);localStorage.removeItem(HINT_KEY);}}catch{}};
// The account used last time (kept on this device only), so Google skips its account list.
const accountHint=()=>{try{const v=localStorage.getItem(HINT_KEY)||'';return /^[^\s@]+@[^\s@]+$/.test(v)?v:'';}catch{return '';}};
async function rememberAccount(token){try{const r=await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',{headers:{Authorization:'Bearer '+token}});if(!r.ok)return;const mail=(await r.json())?.user?.emailAddress;if(typeof mail==='string'&&/^[^\s@]+@[^\s@]+$/.test(mail))localStorage.setItem(HINT_KEY,mail);}catch{}}
const isIOS=()=>/iP(hone|ad|od)/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
export function googleRedirect(tool){const state=crypto.randomUUID();try{sessionStorage.setItem('madar-oauth-state',JSON.stringify({state,tool,at:Date.now()}));}catch{}
 const u=new URL('https://accounts.google.com/o/oauth2/v2/auth');u.search=new URLSearchParams({client_id:CLIENT,redirect_uri:location.origin+'/oauth-return.html',response_type:'token',scope:SCOPE,...(knownVisitor()?(accountHint()?{login_hint:accountHint()}:{}):{prompt:'select_account'}),include_granted_scopes:'false',state}).toString();location.assign(u.href);}
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('');
const hash=async b=>new Uint8Array(await crypto.subtle.digest('SHA-256',b));
function gis(){if(window.google?.accounts?.oauth2)return Promise.resolve();if(gisPromise)return gisPromise;gisPromise=new Promise((resolve,reject)=>{const s=document.createElement('script');s.src='https://accounts.google.com/gsi/client';s.async=true;s.onload=()=>resolve();s.onerror=()=>{s.remove();gisPromise=null;reject(Error('تعذر تحميل اتصال Google؛ تحقق من الشبكة وأعد فتح الأداة'));};document.head.append(s);});return gisPromise;}
async function rawAPI(action,body={},signal,retries=2){
 if(!grant||Date.now()>=expires)throw Error('انتهى اتصال Google (يدوم ساعة). اضغط «الاتصال بـGoogle» ثم «متابعة آخر عملية»؛ شغلك مكمّل على Colab.');
 for(let attempt=0;;attempt++){
  try{const r=await fetch('/api/colab/'+action,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,googleToken:grant,...(driveGranted?{drive:true}:{})}),signal});let data;try{data=await r.json();}catch{const e=Error('تعذر رد الخادم؛ تحقق من دخول مدار');e.status=r.status;throw e;}if(!r.ok){if(r.status===401){grant='';expires=0;driveGranted=false;keepToken();}const e=Error(data.error||'تعذر اتصال Colab');e.status=r.status;e.code=data.code;e.failureCode=data.failureCode;throw e;}return data;
  }catch(e){if(signal?.aborted||attempt>=retries||!(e instanceof TypeError||[429,502,503,504].includes(e.status)))throw e;const notice=document.getElementById('colabProgress');if(notice)notice.textContent='انقطع الاتصال مؤقتًا؛ إعادة المحاولة تلقائيًا '+(attempt+1)+'/2…';await pause(1000*(attempt+1),signal||new AbortController().signal);}
 }
}

async function readPart(runtime,jobId,tool,index,signal,artifact){
 if(!grant||Date.now()>=expires)throw Error('انتهى اتصال Google (يدوم ساعة). اضغط «الاتصال بـGoogle» ثم «متابعة آخر عملية»؛ شغلك مكمّل على Colab.');
 const r=await fetch('/api/colab/download',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({runtime,jobId,tool,index,binary:true,...(artifact?{artifact}:{}),googleToken:grant}),signal});
 if(r.ok&&r.headers.get('Content-Type')?.startsWith('application/octet-stream'))return new Uint8Array(await r.arrayBuffer());
 let out;try{out=await r.json();}catch{const e=Error('تعذر نقل جزء النتيجة؛ أعد المحاولة');e.status=r.status;throw e;}
 if(!r.ok){if(r.status===401){grant='';expires=0;driveGranted=false;keepToken();}const e=Error(out.error||'تعذر تنزيل جزء النتيجة');e.status=r.status;e.retryAfterMs=Number(r.headers.get('Retry-After'))*1000;throw e;}
 if(typeof out.data!=='string')throw Error('صيغة جزء النتيجة غير صالحة');
 return Uint8Array.from(atob(out.data.replace(/\s/g,'')),c=>c.charCodeAt(0));
}
// Tools whose libraries and models are prepared in the background while the file uploads.
const WARM=['separate','dub','asr','translate'];
async function apiPart(runtime,jobId,tool,index,signal,artifact){const c=new AbortController(),abort=()=>c.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)c.abort();const timer=setTimeout(()=>c.abort(),65000);try{return await readPart(runtime,jobId,tool,index,c.signal,artifact);}catch(e){if(c.signal.aborted&&!signal?.aborted){const timeout=Error('تأخر نقل الجزء؛ ستُعاد المحاولة مع الاحتفاظ بالأجزاء المكتملة');timeout.status=408;throw timeout;}throw e;}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}}
let tabStorage;try{tabStorage=sessionStorage;}catch{}const sessions=new ToolSessions(tabStorage);
const legacyRuntime=()=>{try{return JSON.parse(localStorage.getItem(KEY))?.runtime;}catch{return null;}};
let sessionPolicy='ask';try{sessionPolicy=localStorage.getItem('madar-session-policy')==='auto'?'auto':'ask';}catch{}
let observedRuntimes=[];const allRuntimeNames=()=>[...new Set([...sessions.list().map(j=>j.runtime),...observedRuntimes,legacyRuntime()].filter(Boolean))];
export async function closeAllColab(){if(!grant||Date.now()>=expires)throw Error('اتصل بـGoogle من إحدى الأدوات أولًا لإنهاء الجلسات');let discovered=true;try{observedRuntimes=(await rawAPI('sessions')).runtimes;}catch{discovered=false;}const runtimes=allRuntimeNames();if(!runtimes.length){if(!discovered)throw Error('تعذر فحص جلسات Google؛ أعد الاتصال والمحاولة');return{closed:[],failed:[],discovered:true};}const result=await rawAPI('closeall',{runtimes});for(const name of result.closed||[])sessions.clearRuntime(name);observedRuntimes=observedRuntimes.filter(n=>!(result.closed||[]).includes(n));if((result.closed||[]).includes(legacyRuntime()))try{localStorage.removeItem(KEY);}catch{}updateSessionPanel();return{...result,discovered};}
function updateSessionPanel(){const panel=document.querySelector('#colabSessions');if(!panel)return;panel.querySelector('[data-session-count]').textContent=String(sessions.list().filter(j=>j.allocated).length);const list=panel.querySelector('[data-tool-sessions]');if(!list)return;list.replaceChildren();for(const j of sessions.list()){const row=document.createElement('div');row.className='session-row';const label=document.createElement('span');label.textContent=(cloudCatalog.find(t=>t.task===j.kind)?.title||({separate:'إزالة الموسيقى',download:'تحميل الروابط'}[j.kind])||j.kind)+' · '+(j.gpu||'Colab')+' · '+(j.allocated?'مخصصة':'طلب تخصيص');const button=document.createElement('button');button.className='button secondary';button.textContent='إنهاء';button.onclick=async()=>{button.disabled=true;try{await rawAPI('stop',{runtime:j.runtime});sessions.clearRuntime(j.runtime);observedRuntimes=observedRuntimes.filter(n=>n!==j.runtime);updateSessionPanel();}catch(e){panel.querySelector('[data-close-status]').textContent=e.message;button.disabled=false;}};row.append(label,button);list.append(row);}}
export function mountSessionPanel(root){root.innerHTML='<details class="cloud-settings" id="colabSessions"><summary>الجلسات السحابية · <span data-session-count>0</span></summary><p data-google-count>لم يُفحص عدد جلسات Google بعد؛ اتصل بحسابك من أي أداة.</p><p>لكل أداة جلسة ونتيجة مستقلتان. Google تحدد عدد الجلسات المتزامنة حسب الموارد والحساب؛ لا يوجد عدد مضمون. تعدد GPU يستهلك رصيدًا أكثر.</p><label class="field">عند امتلاء الجلسات<select data-session-policy><option value="ask">اسألني عن الجلسة التي تُغلق</option><option value="auto">أغلق أقدم جلسة منتهية ذات نتيجة محفوظة هنا</option></select></label><p class="micro">لن نغلق عملية تعمل تلقائيًا. قد يكون الرفض بسبب عدم توفر GPU، وإغلاق جلسة لا يضمن تخصيصه.</p><div data-tool-sessions></div><button class="button secondary full" data-close-all>إنهاء جميع جلسات مدار الآن</button><p data-close-status role="status">عند مغادرة الصفحة نرسل طلب إنهاء جماعي. قد لا يصل الطلب عند إغلاق المتصفح بالقوة أو انقطاع الشبكة؛ زر الإنهاء يؤكد النتيجة قبل الخروج. يتوقف عامل المعالجة احتياطيًا بعد فقد نبض الصفحة لخمس دقائق، وهذا وحده لا يحذف تخصيص Google.</p></details>';const policy=root.querySelector('[data-session-policy]');policy.value=sessionPolicy;policy.onchange=()=>{sessionPolicy=policy.value;try{localStorage.setItem('madar-session-policy',sessionPolicy);}catch{}};root.querySelector('[data-close-all]').onclick=async()=>{const message=root.querySelector('[data-close-status]');try{const r=await closeAllColab();message.textContent=r.failed?.length?'تعذر إنهاء '+r.failed.length+' جلسة؛ اتصل بـGoogle وأعد المحاولة.':r.discovered===false?'أُغلقت الجلسات المسجلة، لكن تعذر فحص بقية جلسات Google.':'أكدت Google طلب إنهاء جميع جلسات مدار المكتشفة.';}catch(e){message.textContent=e.message;}};updateSessionPanel();}
if(typeof window!=='undefined'){
 window.addEventListener('pagehide',()=>{if(!grant||Date.now()>=expires)return;const runtimes=allRuntimeNames();if(!runtimes.length)return;try{tabStorage?.setItem('madar-closing','1');}catch{}const body=JSON.stringify({runtimes,background:true,googleToken:grant});const queued=navigator.sendBeacon?.('/api/colab/closeall',new Blob([body],{type:'application/json'}));if(!queued)fetch('/api/colab/closeall',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body,keepalive:true}).catch(()=>{});});
 const pulseBusy=new Set();const pulse=()=>{if(!grant||Date.now()>=expires||document.visibilityState==='hidden')return;for(const j of sessions.list())if(j.allocated&&!pulseBusy.has(j.runtime)){pulseBusy.add(j.runtime);rawAPI('pulse',{runtime:j.runtime,tool:j.kind},undefined,0).catch(()=>{}).finally(()=>pulseBusy.delete(j.runtime));}};setInterval(pulse,30000);document.addEventListener('visibilitychange',pulse);
}
const pause=(ms,signal)=>new Promise((res,rej)=>{if(signal.aborted)return rej(new DOMException('Cancelled','AbortError'));const abort=()=>{clearTimeout(t);rej(new DOMException('Cancelled','AbortError'));},t=setTimeout(()=>{signal.removeEventListener('abort',abort);res();},ms);signal.addEventListener('abort',abort,{once:true});});
function base64(bytes){let out='';for(let at=0;at<bytes.length;at+=32768)out+=String.fromCharCode(...bytes.subarray(at,at+32768));return btoa(out);}
export function mountColabTool(content,{onResult,downloadMode=false,taskSpec=null,onOpen,onRecipe,toolExists,initialSubtitles,wizard=true,onEvent}){
 content.innerHTML=`<div class="colab-intro"><span class="colab-badge">Google Colab</span><h3>فصل الموسيقى بحساب Google</h3><p>اختر المقطع، نشيل الموسيقى ويبقى الكلام واضح.</p></div>
 <fieldset class="model-pick" id="colabModelPick"><legend>نموذج الفصل</legend><label class="model-card"><input type="radio" name="colabModel" value="fast" checked><b>السريع · MDX</b></label><label class="model-card"><input type="radio" name="colabModel" value="precise"><b>الدقيق · RoFormer</b></label></fieldset><p class="micro model-note" id="colabModelNote"></p>
 <button class="button full fast-start" id="colabFast" type="button" hidden>⚡ ابدأ الحين بالمعالج السريع<small>بدون ربط Google</small></button><div class="actions"><button class="button full" id="colabConnect" disabled>تحميل اتصال Google…</button><button class="button secondary" id="colabDisconnect">قطع الاتصال</button></div><p id="colabAccount" class="notice" aria-live="polite">اتصل بحساب Google لاستخدام أدوات Colab.</p>
 <label class="field"><span id="colabFileLabel">الصوت أو الفيديو</span><input id="colabFile" type="file" accept="audio/*,video/*"></label><p id="colabFilename" class="micro"></p>
 <div class="fields-row"><label class="field">GPU<select id="colabGPU"><option value="T4">T4 — الخيار الأول</option><option value="L4">L4</option><option value="A100">A100</option></select></label><label class="field">الناتج<select id="colabMode"><option value="audio">صوت فقط</option><option value="video">فيديو بدون موسيقى</option></select><select id="colabOutputFormat" aria-label="صيغة حفظ النتيجة"></select></label></div>
 <label class="field">نطاق الفصل<select id="colabRange"><option value="full">كامل المقطع</option><option value="part">جزء محدد</option></select></label><div class="fields-row" id="colabTimeFields" hidden><label class="field">البداية (دقيقة:ثانية)<input id="colabStart" type="text" inputmode="numeric" value="0:00" dir="ltr" maxlength="8"></label><label class="field">مدة الجزء (دقيقة:ثانية)<input id="colabDuration" type="text" inputmode="numeric" value="3:00" dir="ltr" maxlength="8"></label></div><p class="micro" id="colabTimeHint" hidden>مثال: 1:30 يعني دقيقة ونص.</p>
 <div class="micro colab-consent"><input id="colabConsent" type="checkbox" checked hidden><span>المعالجة تصير في Colab بحسابك.</span></div>
 <div class="actions"><button class="button full" id="colabRun">رفع الملف وبدء الفصل</button><button class="button secondary full" id="colabResume">متابعة العملية والنتيجة</button><button class="button secondary full" id="colabStop">إنهاء الجلسة وحذف ملفاتها</button></div>
 <div id="colabProgress" class="notice" role="status" aria-live="polite">لم يبدأ الفصل.</div><div id="colabError" class="inline-error" role="alert"></div><div id="colabResult"></div>
 <p class="micro" id="colabLimits">خلّ الصفحة مفتوحة لين تخلص العملية.</p>
 <p class="micro drive-usage" id="colabDriveUsage" hidden><span></span> <button type="button" class="text-btn" id="colabDriveClear">امسح</button></p>
 <details class="cloud-settings" id="colabPrivacy"><summary>الخصوصية ومتطلبات التشغيل</summary><p>يطلب مدار صلاحية Colab، وصلاحية مجلد مخفي خاص بمدار في Drive حقك (ما يشوف ملفاتك الثانية). في المجلد نحفظ أدوات الفصل والنماذج عشان تشتغل أسرع المرة الجاية، بحد أقصى 6 GB، وتقدر تمسحها متى ما بغيت. تصريح Google مؤقت في ذاكرة الصفحة، ولا يُحفظ في التخزين الدائم. تُحفظ معرّفات الجلسة وحالة تخصيصها للاسترجاع؛ المدخلات وتصريح Google لا يُحفظان في المتصفح بشكل دائم. الملفات تمر عبر وسيط مدار إلى جلسة Google، ولا تُخزّن في مدار.</p><p>يتطلب هذا الاستخدام خطة مؤهلة ورصيد وحدات متاحًا. تحقق منه في إعدادات الاشتراك داخل Colab. توفر GPU ووقت الجلسة يخضعان لحسابك. النموذج قد يحذف بعض المؤثرات أو يبقي آثار موسيقى؛ راجع النتيجة.</p><a class="text-btn" href="https://colab.research.google.com/" target="_blank" rel="noopener noreferrer">حسابي في Colab ↗</a><a class="text-btn" href="/Madar_Colab_Separation.ipynb" download>دفتر الفصل اليدوي كخيار احتياطي</a></details>`;
 const formatOptions=()=>{const select=content.querySelector('#colabOutputFormat');select.replaceChildren(...(content.querySelector('#colabMode').value==='video'?VIDEO_OUTPUTS:AUDIO_OUTPUTS).map(([value,title])=>{const o=document.createElement('option');o.value=value;o.textContent=title;return o;}));};content.querySelector('#colabMode').addEventListener('change',formatOptions);formatOptions();
 const editedFields=new Set();const toolKey=taskSpec?.task||(downloadMode?'download':'separate');const q=s=>content.querySelector(s);let disposed=false,busy=false,connectionReady=false,control,job=sessions.get(toolKey),file,account,stopping=false,resultKey='',inlineURL,transferKey='',partialParts=new Map(),previewCleanup,captionEditor,resizePreview,selectedFiles=[],completedFiles=new Set(),batchBytes=0;const allocationLog=document.createElement('ol');allocationLog.className='allocation-log micro';allocationLog.setAttribute('aria-label','سجل تخصيص الموارد لهذه الأداة');const support=document.createElement('details');support.className='cloud-settings';support.id='colabSupport';support.hidden=true;const supportTitle=document.createElement('summary');supportTitle.textContent='تفاصيل الدعم';const copyLog=document.createElement('button');copyLog.type='button';copyLog.className='button secondary full';copyLog.textContent='نسخ التفاصيل';
 // Exact, copyable support details: clock time, seconds since the run started, and what happened.
 copyLog.onclick=async()=>{const text=['مدار — '+(q('h3')?.textContent||toolKey)+' · '+new Date().toISOString(),navigator.userAgent,...[...allocationLog.children].map(li=>li.textContent)].join('\n');try{await navigator.clipboard.writeText(text);copyLog.textContent='تم النسخ ✓';setTimeout(()=>copyLog.textContent='نسخ التفاصيل',2500);}catch{const area=document.createElement('textarea');area.value=text;area.readOnly=true;area.className='transcript-output';copyLog.replaceWith(area);area.select();}};
 support.append(supportTitle,allocationLog,copyLog);q('#colabResult').after(support);let previousAllocation='',runStart=0;const secs=ms=>(ms/1000).toFixed(1)+'s';const sizeMB=n=>(n/1048576).toFixed(2)+' MB';const speed=(n,ms)=>ms>0?(n/1048576/(ms/1000)).toFixed(2)+' MB/s':'—';
 // Which separation model the visitor picked (remembered on this device).
 const MODEL_KEY='madar-sep-model',MODAL_MAX_SECONDS=25*60,BATCH_MAX=10,BATCH_BYTES=2048*1048576;
 const modelPick=q('#colabModelPick');
 const chosenModel=()=>toolKey==='separate'&&!downloadMode&&!taskSpec&&q('input[name="colabModel"]:checked')?.value==='precise'?'precise':'fast';
 const MODEL_NOTES={fast:'السريع: ممتاز في أغلب المقاطع وسريع. أضعف شوي مع الآلات اللي تمد النغمة، مثل النفخ والناي والكمان والكيبورد.',precise:'الدقيق: أنظف بكثير ويشيل حتى الآلات الصعبة مثل الناي والنفخ، وأبطأ من السريع بشوي بس.'};
 const syncModel=()=>{for(const c of content.querySelectorAll('.model-card'))c.classList.toggle('chosen',!!c.querySelector('input')?.checked);const n=q('#colabModelNote');if(n)n.textContent=MODEL_NOTES[chosenModel()];};
 const setModel=(value,save)=>{const r=q('input[name="colabModel"][value="'+(value==='precise'?'precise':'fast')+'"]');if(r)r.checked=true;if(save)try{localStorage.setItem(MODEL_KEY,value==='precise'?'precise':'fast');}catch{}syncModel();};
 if(toolKey!=='separate'||downloadMode||taskSpec){modelPick.remove();q('#colabModelNote').remove();}
 else{q('#colabFile').multiple=true;q('#colabFileLabel').textContent='الصوت أو الفيديو · تقدر تختار حتى '+BATCH_MAX+' مقاطع مع بعض';setTimeout(()=>resumeBatch().catch(()=>{}),0);try{setModel(localStorage.getItem(MODEL_KEY)||'fast',false);}catch{}syncModel();
  for(const r of content.querySelectorAll('input[name="colabModel"]'))r.addEventListener('change',()=>setModel(r.value,true));
  }
 const logAllocation=t=>{if(t===previousAllocation)return;support.hidden=false;previousAllocation=t;const row=document.createElement('li');row.dir='auto';const now=new Date();row.textContent=now.toTimeString().slice(0,8)+'.'+String(now.getMilliseconds()).padStart(3,'0').slice(0,1)+(runStart?' · +'+secs(Date.now()-runStart):'')+' · '+t;allocationLog.append(row);while(allocationLog.children.length>120)allocationLog.firstElementChild.remove();};
 let remember=j=>{sessions.set(toolKey,j);updateSessionPanel();};const api=(action,body={},signal,retries)=>rawAPI(action,{...body,...(body.runtime?{jobId:job?.jobId,tool:toolKey}:{})},signal,retries);
 // A fresh Colab machine can take longer than one web request to accept the first command;
 // that is "not ready yet", not a failure: wait a few seconds and ask again.
 const runJob=async(body,signal)=>{for(let i=0;;i++){try{const r=await api('run',body,signal);if(!r?.pending)return r;logAllocation('Colab ما أكّد بدء العملية بعد؛ نعيد الطلب ('+(i+1)+'/8)');}catch(e){if(signal?.aborted||i>=7||!(e instanceof TypeError||[502,503,504].includes(e.status)))throw e;logAllocation('أمر البدء ما وصل الجلسة ('+(e.code||e.status||e.name)+')؛ نعيد ('+(i+1)+'/8)');}message('الجلسة الجديدة تتجهز عند Google؛ نعيد أمر البدء بعد ثواني…');await pause(4000,signal);}};
 const updateRange=()=>{const full=q('#colabRange').value==='full';q('#colabTimeFields').hidden=full;q('#colabTimeHint').hidden=full;q('#colabStart').disabled=full;q('#colabDuration').disabled=full;};q('#colabRange').onchange=updateRange;updateRange();
 if(downloadMode){q('h3').textContent='تحميل المقاطع من الروابط';q('.colab-intro p').textContent='الصق رابط مقطع عام لتحميله، ثم عاينه واحفظه هنا. توفر التحميل يخضع للمنصة.';q('.colab-badge').textContent='Colab · تحميل روابط';q('#colabFile').closest('label').hidden=true;q('#colabGPU').querySelector('option[value="A100"]').remove();const cpuOption=document.createElement('option');cpuOption.value='CPU';cpuOption.textContent='CPU — سريع للتحميل';q('#colabGPU').append(cpuOption);q('#colabGPU').value='CPU';q('#colabMode').closest('label').hidden=true;q('#colabRange').closest('label').hidden=true;const label=document.createElement('label');label.className='field';label.textContent='رابط المقطع العام';const input=document.createElement('input');input.id='colabLink';input.type='url';input.dir='ltr';input.placeholder='https://…';input.maxLength=2000;label.append(input);q('#colabFilename').after(label);const shareButton=document.createElement('button');shareButton.className='button secondary full';shareButton.textContent='مشاركة الرابط لتطبيق مدار أو تطبيق آخر';shareButton.onclick=async()=>{try{const link=downloadURL(input.value);if(navigator.share)await navigator.share({text:link,title:'تحميل المقطع في مدار'});else{await navigator.clipboard.writeText(link);message('نُسخ الرابط؛ افتح محمّل الروابط في تطبيق مدار والصقه.');}}catch(e){if(e.name!=='AbortError')fail(e);}};/* hidden until the Madar app is released */shareButton.hidden=true;label.after(shareButton);q('#colabRun').textContent='تحميل المقطع من الرابط';q('#colabConsent').parentNode.lastChild.textContent='بالضغط على التحميل، يروح الرابط إلى Google والمنصة عشان نحمّل لك مقطعًا يحق لك حفظه.';q('#colabStop').textContent='إنهاء جلسة التحميل وحذف ملفاتها';q('#colabPrivacy').querySelectorAll('p')[1].textContent='يدعم رابط مقطع عام واحد. قد تمنع المنصة الوصول من Colab حتى لو كان الرابط يعمل على جهازك. المقاطع الخاصة والمحمية وقوائم التشغيل غير مدعومة.';}

 if(taskSpec){
  q('#colabFile').closest('label').firstChild.textContent='ملف الأداة';q('#colabStop').textContent='إنهاء جلسة Colab وحذف ملفاتها';q('#colabPrivacy summary').textContent='الخصوصية ومتطلبات التشغيل';q('h3').textContent=taskSpec.title;q('.colab-intro p').textContent=taskSpec.desc+'.';q('.colab-badge').textContent='Google Colab';q('#colabFile').accept=pickerAccept(taskSpec.accept||'');q('#colabFile').closest('label').hidden=!!taskSpec.noFile;q('#colabMode').closest('label').hidden=true;q('#colabRange').closest('label').hidden=true;q('#colabRun').textContent='بدء '+taskSpec.title;q('#colabProgress').textContent='جاهز لبدء الأداة.';q('#colabPrivacy').querySelectorAll('p')[1].textContent='راجع النتيجة قبل الاعتماد. توفر الموارد ومدة الجلسة تخضع لحسابك؛ لا يوجد ضمان لجودة أو سرعة كل ملف.';
  if(['burn','convert','resize'].includes(taskSpec.task)){const option=q('#colabGPU option[value="A100"]');if(option)option.textContent='A100 — بدون NVENC؛ ترميز الفيديو على CPU';}
  if(taskSpec.cpu){const o=document.createElement('option');o.value='CPU';o.textContent='CPU — مناسب لهذه الأداة';q('#colabGPU').append(o);q('#colabGPU').value='CPU';}
  if(taskSpec.gpus)for(const o of [...q('#colabGPU').options])if(!taskSpec.gpus.includes(o.value))o.remove();
  const fields=document.createElement('div');fields.className='cloud-task-fields';
  for(const field of taskSpec.fields){const label=document.createElement('label');label.className='field';label.textContent=field.label;const input=document.createElement(field.type==='textarea'?'textarea':field.type==='select'?'select':'input');input.id='cloud-'+field.id;input.dataset.cloudField=field.id;input.addEventListener('input',()=>editedFields.add(field.id));input.addEventListener('change',()=>editedFields.add(field.id));if(field.type==='select')for(const [value,text] of field.options){const o=document.createElement('option');o.value=value;o.textContent=text;input.append(o);}else if(field.type==='file'){input.type='file';input.accept=pickerAccept(field.accept);}else if(field.type==='number'){input.type='number';input.min=field.min;input.max=field.max;input.step='1';}else input.maxLength=field.max;if(field.default!==undefined)input.value=field.default;label.append(input);fields.append(label);}q('#colabFilename').after(fields);
  if(taskSpec.task==='imagegen'){const prompt=q('#cloud-prompt'),name=q('#cloud-name');let automatic=true;name.addEventListener('input',()=>automatic=false);prompt.addEventListener('input',()=>{if(automatic)name.value=requestedName(prompt.value);});if(onOpen){const local=document.createElement('button');local.className='button secondary full';local.textContent='تصميم اسم عربي فورًا دون GPU';local.onclick=()=>onOpen('namedesign',[],{name:name.value||requestedName(prompt.value)});q('.colab-intro').after(local);}}
  if(taskSpec.task==='translate'){q('#cloud-target').value='ar';q('#cloud-source').value='ja';}
 }
 if(initialSubtitles&&q('#cloud-subtitles')){const note=document.createElement('p');note.className='notice';note.textContent='أُرفق ملف التوقيت الناتج تلقائيًا؛ يمكنك اختيار ملف آخر لاستبداله.';q('#cloud-subtitles').after(note);}
 if(taskSpec?.preferHighMemory){const label=document.createElement('label');label.className='field';label.textContent='ذاكرة الجلسة';const select=document.createElement('select');select.id='colabMemory';for(const [value,text] of [['auto','تلقائي'],['standard','RAM قياسية'],['high','RAM مرتفعة']] ){const o=document.createElement('option');o.value=value;o.textContent=text;select.append(o);}label.append(select);const note=document.createElement('small');note.textContent='يُختار تلقائيًا إعداد متاح لنفس المورد. هذا الخيار يخص ذاكرة الجلسة.';label.append(note);q('#colabGPU').closest('.fields-row').after(label);select.onchange=()=>{if(account)task(check);};}
 if(job?.allocated&&[...q('#colabGPU').options].some(o=>o.value===job.gpu)){q('#colabGPU').value=job.gpu;if(q('#colabMemory'))q('#colabMemory').value=job.highMemory?'high':'standard';const note=document.createElement('p');note.className='micro';note.textContent='هذه الأداة تستخدم جلستها المحفوظة على '+job.gpu+'؛ لتغيير المورد أنهِ جلستها أولًا.';q('#colabGPU').closest('label').after(note);}
 if(taskSpec?.task==='asr'&&onOpen){const options=document.createElement('details');options.className='cloud-settings';options.innerHTML='<summary>لدي نص أو ترجمة جاهزة / خدمة بديلة</summary>';for(const [id,text]of [['cloudtranslate','ترجمة ملف نص أو SRT'],['cloudburn','كتابة ملف SRT على الفيديو'],['transcribe','تفريغ بمفتاح Groq'],['translate','ترجمة بمفتاح Groq']]){const b=document.createElement('button');b.className='button secondary full';b.textContent=text;b.onclick=()=>onOpen(id);options.append(b);}q('#colabLimits').after(options);}
 if(['asr','burn'].includes(taskSpec?.task)){
  const host=document.createElement('div');q('#colabConsent').parentNode.before(host);captionEditor=mountCaptionEditor(host);for(const key of ['position','fontSize','fontColor'])q('#cloud-'+key)?.closest('label').setAttribute('hidden','');
  const sync=()=>{const video=file?['mp4','mkv','mov','webm','avi','mpeg'].includes(file.name.split('.').pop().toLowerCase())&&!file.type.startsWith('audio/'):['mp4','mkv','mov','webm','avi','mpeg'].includes(job?.config?.ext);const op=q('#cloud-operation');if(op){for(const o of op.options){o.disabled=/Burn$/.test(o.value)&&!video;o.hidden=o.disabled;}if(op.selectedOptions[0]?.disabled)op.value='transcribe';const translate=['transcribeTranslate','transcribeTranslateBurn'].includes(op.value);for(const k of ['source','target','names'])q('#cloud-'+k).closest('label').hidden=!translate;host.hidden=!/Burn$/.test(op.value);}else host.hidden=!video;};captionEditor.sync=sync;q('#cloud-operation')?.addEventListener('change',sync);q('#colabFile').addEventListener('change',()=>{file=q('#colabFile').files[0];if(file)captionEditor.load(file);sync();});sync();
 }
 if(taskSpec?.task==='resize'){
  const fields=q('.cloud-task-fields'),host=document.createElement('section');fields.before(host);resizePreview=mountResizePreview(host,{ratio:q('#cloud-ratio'),fit:q('#cloud-fit'),stretch:q('#cloud-stretch')});host.querySelector('.resize-controls').append(fields);q('#colabFile').addEventListener('change',()=>{const f=q('#colabFile').files[0];if(f)resizePreview.load(f);});
 }
 const queueStatus=document.createElement('p');queueStatus.className='micro';q('#colabFilename').after(queueStatus);if(taskSpec&&!taskSpec.noFile){q('#colabFile').multiple=true;}
 const wantsHighMemory=()=>taskSpec?.highMemory===true||(q('#colabMemory')?.value==='auto'?memoryProfile(q('#colabGPU').value,account)==='high':q('#colabMemory')?.value==='high');
 const eligibleGPU=(gpu,info)=>gpu==='CPU'?!!info.cpu:q('#colabMemory')?.value==='auto'?!!memoryProfile(gpu,info):(wantsHighMemory()?info.highMemorySpecs||[]:info.specs).some(s=>s.accelerator===gpu);
 const refreshMemory=()=>{if(!account||!q('#colabMemory'))return;for(const o of q('#colabMemory').options)o.disabled=o.value==='auto'?false:!memoryProfile(q('#colabGPU').value,account,o.value);};
 // Progress from start to finish: which step of how many, the step's own measured progress and
 // remaining time, and the time since the start (ticking every second).
 let rail=null,lastText='',pendingMux=null,fastDenied=false;
 const FAST_OUTS=['mp3','m4a','wav','flac','ogg','opus','aac'],FAST_MAX=150*1048576;
 const fastReady=()=>{try{const r=clipRange(q('#colabRange').value,q('#colabStart').value,q('#colabDuration').value);return !!fastPlan(file,r.start,r.duration);}catch{return false;}};
 const clockText=s=>Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0');
 // Visitors see one sentence, one bar and a countdown; the step-by-step detail goes to the error report only.
 const paint=()=>{if(disposed)return;const box=q('#colabProgress');if(!rail){box.classList.remove('live-progress');box.textContent=lastText;return;}const v=rail.eta.view();const waiting=/ما أعطت|ننتظر Google تعطي|نجرب جهاز/.test(lastText)&&(Date.now()-rail.stepAt)>45000;box.classList.add('live-progress');box.innerHTML='<b></b><span class="progress-track"><i></i></span><small></small>';box.querySelector('b').textContent=v.label;box.querySelector('i').style.width=v.percent.toFixed(1)+'%';box.querySelector('small').textContent=waiting?'Google تجهز كرت الشاشة لحسابك؛ لحظات…':v.text;};
 const message=t=>{lastText=userProgress(t);if(!/٪/.test(t))try{logAllocation(String(t).slice(0,160));}catch{}rail?.eta.hint(t);paint();};
 const startRail=(steps,etaTool=toolKey)=>{stopRail();runStart=Date.now();const media=file?[file]:[];rail={steps,at:0,began:Date.now(),stepAt:Date.now(),timer:setInterval(paint,1000),eta:createEta({tool:etaTool,steps,bytes:media.reduce((n,f)=>n+(f?.size||0),0)})};const eta=rail.eta;if(media[0])mediaSeconds(media[0]).then(s=>eta.setMedia(s));try{logAllocation('بداية · '+steps.join(' ← '));}catch{}};
 // How long each stage took, for the support details: shows where the time really goes.
 const stageDone=()=>{try{logAllocation('⏱ '+rail.steps[rail.at]+' = '+secs(Date.now()-rail.stepAt));}catch{}rail.stepAt=Date.now();};
 const step=name=>{bbStage(name);if(!rail)return;const i=rail.steps.indexOf(name);if(i>=0&&i>=rail.at){if(i>rail.at){stageDone();rail.eta.enter(name);}rail.at=i;paint();}};
 const stopRail=()=>{if(!rail)return;stageDone();rail.eta.finish();try{logAllocation('⏱ المجموع = '+secs(Date.now()-rail.began));}catch{}clearInterval(rail.timer);rail=null;paint();};
 const rate=p=>Math.round(p.percent)+'٪'+(p.bytesPerSecond>0?' · '+(p.bytesPerSecond/1048576).toFixed(1)+' MB/s · باقي '+(p.remainingSeconds>=60?clockText(p.remainingSeconds)+' دقيقة':p.remainingSeconds+' ثانية'):' · نقيس السرعة');
 // Sending the file: straight to the visitor's Drive when allowed (full speed, starts while
 // Google is still preparing the session); otherwise through the site, three parts at a time.
 async function sendFile(source,signal,early){
  const chunks=Math.ceil(source.size/PART);const manifestOf=async hs=>{const m=new Uint8Array(hs.length*32);hs.forEach((h,i)=>m.set(h,i*32));return hex(await hash(m));};
  if(early){const waitFrom=performance.now();try{const up=await early;logAllocation(up.reused?'الرفع: الملف موجود في Drive من التحميل · بدون رفع':'الرفع: Drive مباشر · '+sizeMB(source.size)+' · انتظرناه هنا '+secs(performance.now()-waitFrom)+(up.ms?' · مدة الرفع كاملة '+secs(up.ms)+' · '+speed(source.size,up.ms):''));if(up.reused)message('الملف موجود في السحابة من التحميل — بدون رفع ✓');return {chunks,sha256:await manifestOf(up.hashes),driveInput:up.id};}catch(e){if(signal.aborted)throw e;try{logAllocation('رفع Drive المباشر تعذر · '+(e.code||e.name||'ERR')+(e.status?' · '+e.status:'')+(e.code?'':' · '+String(e.message||'').slice(0,80)));}catch{}message('الرفع المباشر عبر Drive ما زبط؛ نكمل الرفع عن طريق الموقع…');}}
  const hashes=new Array(chunks),began=performance.now();let next=0,sent=0;
  async function worker(){while(next<chunks){const i=next++;const bytes=new Uint8Array(await source.slice(i*PART,(i+1)*PART).arrayBuffer());hashes[i]=await hash(bytes);await api('upload',{runtime:job.runtime,index:i,data:base64(bytes)},signal);sent+=bytes.length;const el=(performance.now()-began)/1000,bps=el>.3?sent/el:0;message('رفع الملف · '+rate({percent:100*sent/source.size,bytesPerSecond:bps,remainingSeconds:bps?Math.ceil((source.size-sent)/bps):null}));}}
  logAllocation('الرفع: عن طريق الموقع · '+sizeMB(source.size)+' · '+chunks+' أجزاء');await Promise.all(Array.from({length:Math.min(3,chunks)},worker));const took=performance.now()-began;logAllocation('الرفع عن طريق الموقع خلص · '+secs(took)+' · '+speed(source.size,took));
  return {chunks,sha256:await manifestOf(hashes)};
 }
 const earlyDrive=(source,signal)=>{if(!driveGranted||!grant)return null;const ready=takeReady(source);if(ready&&ready.chunks.length===Math.ceil(source.size/PART))return Promise.resolve({id:ready.id,hashes:ready.chunks.map(hexBytes),reused:true});const t0=performance.now();logAllocation('Drive: بدأ الرفع المباشر · '+sizeMB(source.size));const p=driveUpload(source,grant,{name:'madar-io-in-'+crypto.randomUUID(),signal,onRetry:why=>logAllocation('Drive: إعادة محاولة · '+why),onProgress:x=>{if(rail&&rail.steps[rail.at]!=='الرفع'&&rail.at<rail.steps.indexOf('الرفع'))return;message('رفع الملف إلى Google Drive · '+rate(x));}});p.then(up=>{up.ms=performance.now()-t0;logAllocation('Drive: خلص الرفع · '+secs(up.ms)+' · '+speed(source.size,up.ms));},e=>logAllocation('Drive: فشل الرفع بعد '+secs(performance.now()-t0)+' · '+(e.code||e.name||'ERR')+(e.status?' · HTTP '+e.status:'')+' · '+String(e.message||'').slice(0,90)));return p;};
 const fail=e=>{stopRail();if(!disposed)q('#colabError').textContent=q('#colabReview')?'':userFailure(e);if(e?.name!=='AbortError'&&!/توقفت العملية|aborted/i.test(String(e?.message)))report('tool',{tool:toolKey,message:e?.message,code:e?.code||e?.failureCode,status:e?.status,log:[...allocationLog.children].slice(-30).map(li=>li.textContent).join('\n')});};
 const controls=()=>{if(disposed)return;for(const s of ['#colabConnect','#colabRun','#colabResume','#colabDisconnect','#colabFile','#colabGPU','#colabMode','#colabStart','#colabDuration','#colabRange','#colabConsent','#colabLink','#colabMemory'])if(q(s))q(s).disabled=busy||(s==='#colabConnect'&&!connectionReady)||!!job?.allocated&&['#colabGPU','#colabMemory'].includes(s);for(const input of content.querySelectorAll('[data-cloud-field],.model-pick input,.caption-studio input,.caption-studio select,.caption-studio button,.resize-studio input,.resize-studio select,.typed-picker button'))input.disabled=busy;if(!busy)updateRange();try{showFast();}catch{}try{syncStop();}catch{}};
 const syncStop=()=>{if(stopping)return;for(const b of stopButtons()){b.dataset.label??=b.textContent;const cancelOnly=!job&&busy;b.hidden=!job&&!busy;if(!b.classList.contains('stop-done'))b.textContent=cancelOnly?'إلغاء العملية':b.dataset.label;}};
 // The quick engine stays behind the Colab connection; nothing on screen names it.
 const showFast=()=>{const b=q('#colabFast');if(b)b.hidden=true;const c=q('#colabConnect');if(c&&!busy){const on=!!grant&&Date.now()<expires&&!!account;c.textContent=on?'✓ متصل بـ Google · التالي':knownVisitor()?'متابعة بحسابك في Google':'الاتصال بـGoogle وفحص Colab';c.classList.toggle('is-connected',on);}};
 q('#colabFast')?.addEventListener('click',()=>{q('#colabConsent').checked=true;q('#colabRun').click();});
 for(const sel of ['#colabFile','#colabMode','#colabOutputFormat','#colabRange','#colabStart','#colabDuration'])q(sel)?.addEventListener('change',()=>setTimeout(showFast,0));
 const task=async(fn,{lazyGrant=false}={})=>{if(busy)return;busy=true;replacedOnce=false;control=new AbortController();q('#colabError').textContent='';delete q('#colabError').dataset.kind;q('#colabReview')?.remove();q('#colabPlatformHelp')?.remove();q('#colabDiagnostic')?.remove();q('#colabRetry')?.remove();q('#colabReviewTiming')?.remove();controls();const tracked=toolKey==='separate'&&!downloadMode&&!taskSpec;if(tracked)bbStart({tool:toolKey,files:selectedFiles.length||1,mb:Math.round((selectedFiles.length?selectedFiles.reduce((n,f)=>n+f.size,0):file?.size||0)/1048576),model:chosenModel()});try{if(!lazyGrant)try{await freshGrant();}catch{}await fn(control.signal);}catch(e){fail(e);}finally{if(tracked)bbEnd();busy=false;controls();showDriveUsage();}};
 // What Madar keeps in the visitor's Drive to speed tools up, with a way to clear it.
 let clearArmed=false;
 async function showDriveUsage(){const line=q('#colabDriveUsage');if(!line)return;if(!driveGranted||!grant||Date.now()>=expires){line.hidden=true;return;}try{const {total}=await driveCacheList(grant);if(disposed)return;line.hidden=total<=0;line.querySelector('span').textContent='تسريع الأدوات: مدار حافظ لك '+sizeLabel(total)+' من '+sizeLabel(DRIVE_CACHE_CAP)+' في مجلد مخفي بـDrive.';clearArmed=false;q('#colabDriveClear').textContent='امسح';q('#colabDriveClear').hidden=false;}catch{line.hidden=true;}}
 async function check(signal){if(tabStorage?.getItem('madar-closing')){const closed=await closeAllColab();if(closed.failed?.length)throw Error('توجد جلسات لم تؤكد Google إنهاءها؛ اضغط إنهاء جميع الجلسات وأعد المحاولة');tabStorage.removeItem('madar-closing');job=sessions.get(toolKey);}message('اكتمل تفويض Google؛ جارٍ فحص اشتراك Colab والموارد…');const out=await api('check',{},signal);account=out;onEvent?.('connected',out);observedRuntimes=out.runtimes.map(r=>r.name);const count=document.querySelector('[data-google-count]');if(count)count.textContent='Google تعرض '+out.runtimes.length+' جلسة مدار من إجمالي '+(out.activeTotal??out.runtimes.length)+' جلسة بحسابك؛ هذا العدد ليس الحد الأقصى.';if(job?.allocated&&!out.runtimes.some(r=>r.name===job.runtime)){job=null;remember(null);}message('نجح فحص اتصال Colab؛ راجع الإعدادات ثم ابدأ الأداة.');const labels={SUBSCRIPTION_TIER_PRO:'Colab Pro',SUBSCRIPTION_TIER_PRO_PLUS:'Colab Pro+',SUBSCRIPTION_TIER_FREE:'مجاني'};q('#colabAccount').textContent='اتصلنا بحسابك · '+(labels[out.tier]||out.tier)+' · GPU المؤهل: '+((q('#colabMemory')?.value==='auto'?[...out.specs,...out.highMemorySpecs||[]]:(wantsHighMemory()?out.highMemorySpecs||[]:out.specs)).filter(s=>!taskSpec?.gpus||taskSpec.gpus.includes(s.accelerator)).map(s=>s.accelerator).join('، ')||'لا يوجد حاليًا');for(const o of q('#colabGPU').options)o.disabled=job?.gpu===o.value?false:!eligibleGPU(o.value,out);refreshMemory();if(q('#colabGPU').selectedOptions[0]?.disabled){const engine=q('#colabGPU').value,standard=out.specs.some(s=>s.accelerator===engine),high=(out.highMemorySpecs||[]).some(s=>s.accelerator===engine);message(wantsHighMemory()&&standard?'بطاقة '+engine+' مؤهلة بذاكرة قياسية، لكن ملف الذاكرة العالية غير مؤهل. يمكنك اختيار الذاكرة القياسية أو مورد آخر يدويًا.':'المورد '+engine+' غير مؤهل بالملف الحالي؛ اختر موردًا آخر يدويًا. لن نغير اختيارك تلقائيًا.');}else if(job?.gpu)q('#colabGPU').value=job.gpu;return out;}
 gis().then(()=>{if(disposed)return;const client=window.google.accounts.oauth2.initTokenClient({client_id:CLIENT,scope:SCOPE,include_granted_scopes:false,callback:response=>{if(refreshWaiter){const w=refreshWaiter;refreshWaiter=null;if(response.error||!response.access_token){w.reject(Error('refresh'));return;}grant=response.access_token;expires=Date.now()+Math.max(0,(Number(response.expires_in)||3600)-60)*1000;driveGranted=window.google.accounts.oauth2.hasGrantedAllScopes(response,DRIVE_SCOPE);keepToken();w.resolve();return;}if(disposed)return;if(response.error||!response.access_token||!window.google.accounts.oauth2.hasGrantedAllScopes(response,COLAB_SCOPE)){fail(Error('لم يكتمل تفويض Colab؛ اختر حسابك ووافق على الصلاحية'));return;}grant=response.access_token;expires=Date.now()+Math.max(0,(Number(response.expires_in)||3600)-60)*1000;driveGranted=window.google.accounts.oauth2.hasGrantedAllScopes(response,DRIVE_SCOPE);keepToken();rememberVisitor(true);rememberAccount(grant);task(check);},error_callback:e=>{if(refreshWaiter){const w=refreshWaiter;refreshWaiter=null;w.reject(Error('refresh'));return;}if(e.type==='popup_failed_to_open'){googleRedirect(toolKey);return;}fail(Error('أُغلقت نافذة Google قبل اكتمال الاتصال'));}});tokenClient=client;connectionReady=true;controls();q('#colabConnect').textContent=knownVisitor()?'متابعة بحسابك في Google':'الاتصال بـGoogle وفحص Colab';if(grant&&Date.now()<expires){let returned=false;try{returned=!!sessionStorage.getItem('madar-oauth-returned');sessionStorage.removeItem('madar-oauth-returned');}catch{}if(returned){if(!accountHint())rememberAccount(grant);setTimeout(()=>{if(!disposed)task(check);},0);}}q('#colabConnect').onclick=()=>{if(busy){fail(Error('انتظر العملية الحالية أو أنهِ جلسة GPU أولًا'));return;}q('#colabError').textContent='';if(grant&&Date.now()<expires){task(check);return;}if(isIOS()){googleRedirect(toolKey);return;}client.requestAccessToken(knownVisitor()?{prompt:'',...(accountHint()?{login_hint:accountHint()}:{})}:{prompt:'select_account'});};}).catch(fail);
 q('#colabDisconnect').onclick=async()=>{let pending=false;try{if(allRuntimeNames().length){const closed=await closeAllColab();pending=!!closed.failed?.length;}}catch{pending=true;}grant='';expires=0;driveGranted=false;keepToken();rememberVisitor(false);account=null;job=sessions.get(toolKey);q('#colabAccount').textContent=pending?'مُسح التصريح؛ لم يتأكد إنهاء بعض الجلسات. أعد الاتصال بالحساب نفسه لإنهائها.':'مُسح تصريح Google، وأُرسلت طلبات إنهاء الجلسات المسجلة إن وجدت.';};
 // A copy in the page's memory for files up to 150 MB, so running again with the same file (say,
 // with the other model) keeps working even if the phone takes back access to the original.
 function keepReadable(picked){if(toolKey!=='separate'||!picked||picked.size>150*1048576||selectedFiles.length>1)return;picked.arrayBuffer().then(buf=>{if(file!==picked||disposed)return;const copy=new File([buf],picked.name,{type:picked.type,lastModified:picked.lastModified});file=copy;selectedFiles[0]=copy;}).catch(()=>{});}
 q('#colabFile').onchange=()=>{try{requireAccepted([...q('#colabFile').files],taskSpec?.accept||'audio/*,video/*');}catch(e){q('#colabFile').value='';selectedFiles=[];file=null;q('#colabFilename').textContent='';queueStatus.textContent='';fail(e);return;}selectedFiles=[...q('#colabFile').files];completedFiles.clear();batchBytes=0;file=selectedFiles[0];keepReadable(file);previewCleanup?.();q('#colabResult').replaceChildren();resultKey='';if(toolKey==='separate'&&!taskSpec&&!downloadMode&&selectedFiles.length>BATCH_MAX){q('#colabFile').value='';selectedFiles=[];file=null;q('#colabFilename').textContent='';queueStatus.textContent='';fail(Error('اختر حتى '+BATCH_MAX+' مقاطع في المرة الوحدة'));return;}queueStatus.textContent=selectedFiles.length>1?(toolKey==='separate'&&!taskSpec?selectedFiles.length+' مقاطع · تنفصل كلها مع بعض، وتنحفظ في ملف واحد':selectedFiles.length+' ملفات محددة'):'';q('#colabFilename').textContent=file?file.name+' · '+(file.size/1048576).toFixed(1)+' MB':'';};
 async function waitRuntime(signal,closing=false){if(!job?.runtime)throw Error('لا توجد جلسة لاسترجاعها');if(job.id&&job.requestId&&job.gpu&&!job.allocated&&!job.operation){logAllocation('استرجاع طلب '+job.gpu+'؛ لم تُطلب بطاقة بديلة');const op=await api('create',{id:job.id,requestId:job.requestId,gpu:job.gpu,highMemory:job.highMemory===true},signal);if(op.failed&&!closing)throw Error('رفض Colab طلب GPU السابق؛ أنهِ الجلسة');if(!op.done)job.operation=op.name;else job.allocated=true;remember(job);}if(job.operation){const began=Date.now();for(let i=0;Date.now()-began<300000;i++){const waited=Math.round((Date.now()-began)/1000);if(!closing&&job.fallbackOK&&waited>=40){const e=Error('GPU_SLOW');e.gpuSlow=true;throw e;}const op=await api('operation',{operation:job.operation},signal);if(op.failed&&!closing){const e=Error('رفضت Google تخصيص '+job.gpu+' · '+(op.failureCode||'RESOURCE_UNAVAILABLE'));e.allocationRejected=true;logAllocation(e.message);throw e;}if(op.done){delete job.operation;job.allocated=true;remember(job);return;}// Google decides when a GPU is free for this account. After a minute say why it can take
   // long (busy time or the account's free daily limit) and what the user can do; poll less often.
   message(job.gpu==='CPU'?'ننتظر Google تجهز جلسة المعالج (CPU) · '+waited+' ثانية':waited<60?'ننتظر Google تعطي حسابك كرت شاشة (GPU) · '+waited+' ثانية':'Google ما أعطت حسابك كرت شاشة إلى الآن · '+waited+' ثانية. يصير هذا وقت الضغط أو إذا وصل حسابك حد الاستخدام المجاني لليوم. تقدر تنتظر، أو تنهي الجلسة وتجرب بعد ساعات أو بحساب Google ثاني.');await pause(waited<30?2000:4000,signal);}throw Error('Google ما أعطت حسابك كرت شاشة خلال 5 دقائق؛ غالبًا وصل حسابك حد الاستخدام المجاني لليوم أو الضغط عالي. أنهِ الجلسة وجرّب بعد ساعات أو بحساب Google ثاني.');}}
 async function download(state,signal){const key=job.runtime+':'+job.jobId+':'+state.chunks?.[0];if(resultKey===key&&q('#colabResult a')){message('النتيجة جاهزة هنا للتنزيل؛ لا تحتاج الانتقال إلى صفحة النتائج.');return;}if(!Array.isArray(state.chunks)||!state.chunks.length||state.chunks.length>128||!Number.isSafeInteger(state.size)||state.size<1||state.size>256*1048576||![...Object.keys(MEDIA_MIME),'png','txt','srt','zip','docx','pdf'].includes(state.ext))throw Error('بيانات الناتج غير صالحة');const manifest=job.runtime+':'+state.size+':'+state.chunks.join(',');if(transferKey!==manifest){partialParts.clear();transferKey=manifest;}step('التنزيل');const viaSite=(index,partSignal)=>apiPart(job.runtime,job.jobId,toolKey,index,partSignal);const fromDrive=typeof state.driveOutput==='string'&&/^[A-Za-z0-9_-]{10,200}$/.test(state.driveOutput)&&driveGranted&&grant;let parts;
  let cloudCopy=null;const dl0=performance.now();logAllocation('التنزيل: '+(fromDrive?'من Drive':'عن طريق الموقع')+' · '+sizeMB(state.size));if(fromDrive){try{parts=await downloadParts(state,driveFetchPart(state.driveOutput,grant,state.size),{signal,cache:partialParts,onProgress:p=>message('تنزيل النتيجة من Google Drive · '+rate(p))});if(downloadMode&&state.chunks.length)cloudCopy={id:state.driveOutput,chunks:state.chunks,expires:Date.now()+5*3600e3};else driveDelete(state.driveOutput,grant);logAllocation('التنزيل من Drive خلص · '+secs(performance.now()-dl0)+' · '+speed(state.size,performance.now()-dl0));}catch(e){if(signal.aborted)throw e;logAllocation('التنزيل من Drive فشل · '+(e.code||e.name)+(e.status?' · HTTP '+e.status:'')+' · '+String(e.message||'').slice(0,80));message('التنزيل المباشر من Drive ما زبط؛ ننزّل عن طريق الموقع…');}}
  if(!parts){const s0=performance.now();parts=await downloadParts(state,viaSite,{signal,cache:partialParts,onProgress:p=>message('تنزيل النتيجة · '+rate(p))});logAllocation('التنزيل عن طريق الموقع خلص · '+secs(performance.now()-s0)+' · '+speed(state.size,performance.now()-s0));}const mime={...MEDIA_MIME,m4a:'audio/mp4',mp3:'audio/mpeg',mp4:'video/mp4',mkv:'video/x-matroska',png:'image/png',txt:'text/plain;charset=utf-8',srt:'application/x-subrip;charset=utf-8',zip:'application/zip',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',pdf:'application/pdf'}[state.ext],kind=MEDIA_MIME[state.ext]?.startsWith('audio/')?'audio':MEDIA_MIME[state.ext]?.startsWith('video/')?'video':state.ext==='png'?'image':'pdf';let blob=new Blob(parts,{type:mime});if(state.task==='imagegen'){const nameText=state.designName||job.config?.name||q('#cloud-name')?.value||requestedName(job.config?.prompt||q('#cloud-prompt')?.value);if(nameText)blob=await nameOverlay(blob,nameText);}let outExt=state.ext,outKind=kind;if(pendingMux&&(state.task||'separate')==='separate'&&state.ext==='m4a'){step('تركيب الفيديو في جهازك');message('نركّب الصوت النظيف على الفيديو الأصلي في جهازك…');try{blob=await muxAudio(pendingMux.video,blob,pendingMux.ext,p=>message('نركّب الصوت النظيف على الفيديو · '+p+'٪'));outExt=pendingMux.ext;outKind='video';}catch(e){message('ما قدرنا نركّب الفيديو في هذا الجهاز؛ هذا الصوت النظيف جاهز للحفظ.');}pendingMux=null;}
  batchBytes+=blob.size;const titled=downloadMode&&typeof state.title==='string'&&state.title.replace(/[\u0000-\u001f<>:"/\\|?*]+/g,' ').replace(/\s+/g,' ').trim().slice(0,80);const name=titled?titled+'.'+outExt:processedName(job.config?.sourceName||state.sourceName||file?.name,outExt,state.task||'separate',{...(job.config||{}),...(outKind==='video'?{mode:'video',outputFormat:outExt}:{})});const result=onResult(blob,name,outKind);job.state='done';job.hasLocalResult=true;job.lastUsed=Date.now();remember(job);partialParts.clear();if(disposed)return;if(inlineURL)URL.revokeObjectURL(inlineURL);inlineURL=URL.createObjectURL(blob);const box=q('#colabResult');box.replaceChildren();previewCleanup?.();previewCleanup=await renderResultPreview(box,{blob,url:result?.url||inlineURL,name});if(disposed){previewCleanup?.();return;}if(state.task==='asr'&&state.preview?.srt)renderCaptionNext(state);renderChain(box,blob,name,cloudCopy);resultKey=key;const took=rail?(Date.now()-rail.began)/1000:0;stopRail();message('اكتمل'+(took?' في '+clockText(took)+' دقيقة':'')+'. احفظ النتيجة، وأنهِ الجلسة إذا خلصت عشان توفر الرصيد.');}
 // ---- Fast lane: a dedicated GPU on Modal, no Google connection needed. ----
 // The site hands out a few one-use tickets per visitor a day; when there is none left, or the
 // lane fails, the same job continues on the visitor's own Colab like before.
 function fastPlan(f,start,duration){
  if(toolKey!=='separate'||downloadMode||taskSpec||!grant||!f||!f.size||f.size>512*1048576||start||duration||fastDenied)return null;
  const ext=f.name.split('.').pop().toLowerCase(),mode=q('#colabMode').value,fmt=q('#colabOutputFormat').value;if(!MEDIA_INPUTS.includes(ext))return null;
  if(isVideoName(f.name)){if(mode==='audio'&&FAST_OUTS.includes(fmt))return{extract:true,out:fmt,mux:null};if(mode==='video'&&['mp4','mkv','mov'].includes(fmt))return{extract:true,out:'m4a',mux:{video:f,ext:fmt}};return null;}
  return mode==='audio'&&FAST_OUTS.includes(fmt)&&f.size<=FAST_MAX?{extract:false,out:fmt,mux:null}:null;
 }
 async function fastTicketFor(signal){
  const t=await fetch('/api/fast/ticket',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({tool:'separate'}),signal}).then(r=>r.ok?r.json():null).catch(e=>{if(signal.aborted)throw e;return null;});
  if(!t?.ok||!/^https:\/\/[a-z0-9-]+\.modal\.run$/.test(t.endpoint||'')){const why=t?.reason||'off';if(why==='visitor'||why==='site')fastDenied=why;logAllocation('المسار السريع غير متاح: '+why);return null;}
  return t;
 }
 async function fastSubmit(t,payload,out,signal,model){
  const ext=payload.name.split('.').pop().toLowerCase(),up0=performance.now();
  const sub=await fetch(t.endpoint+'/submit',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-Madar-Ticket':t.ticket,'X-Madar-Ext':ext,'X-Madar-Out':out,...(model==='precise'?{'X-Madar-Model':'precise'}:{})},body:payload,signal});
  if(!sub.ok)throw Error('submit HTTP '+sub.status);const {id}=await sub.json();logAllocation('المسار السريع: رفع '+sizeMB(payload.size)+' · '+secs(performance.now()-up0));return id;
 }
 async function fastPoll(endpoint,id,out,signal,{patient=false,every=2500,dropOnAbort=()=>true}={}){
  const began=Date.now();const drop=()=>fetch(endpoint+'/cancel/'+encodeURIComponent(id),{method:'POST',keepalive:true}).catch(()=>{});
  while(Date.now()-began<(patient?40:25)*60e3){await new Promise(r=>setTimeout(r,every));if(signal.aborted){if(dropOnAbort())drop();throw new DOMException('Cancelled','AbortError');}
   const r=await fetch(endpoint+'/result/'+encodeURIComponent(id)+'?out='+out,{signal,cache:'no-store'}).catch(e=>{if(signal.aborted)throw e;return null;});if(!r)continue;const type=r.headers.get('Content-Type')||'';
   if(r.ok&&!type.includes('json')){step('التنزيل');const blob=await r.blob();const inDb=Number(r.headers.get('X-Madar-In-Db')),outDb=Number(r.headers.get('X-Madar-Out-Db'));const removed=Number.isFinite(inDb)&&Number.isFinite(outDb)&&r.headers.get('X-Madar-In-Db')!==null?'قبل '+inDb.toFixed(1)+' dB · بعد '+outDb.toFixed(1)+' dB · نزل '+(inDb-outDb).toFixed(1)+' dB':'';logAllocation('المسار السريع خلص · '+secs(Date.now()-began)+' · '+sizeMB(blob.size)+(removed?' · '+removed:''));const res=new Blob([blob],{type:MEDIA_MIME[out]||type});res.madar=removed;return res;}
   const state=await r.json().catch(()=>({}));if(state.state==='queued'&&Date.now()-began>(patient?20*60e3:30e3)){drop();logAllocation('المسار السريع: ما فيه كرت فاضي بعد 30 ثانية');throw Error('fast queue');}if(state.state==='error'){if(state.error==='TOO_LONG')throw Error('TOO_LONG');throw Error('fast '+(state.error||'FAILED'));}if(r.status===404||state.state==='expired')throw Error('fast EXPIRED');}
  throw Error('fast timeout');
 }
 async function fastSeparate(payload,out,signal,model='fast',{patient=false,quiet=false}={}){
  if(payload.size>FAST_MAX)return null;
  const t=await fastTicketFor(signal);if(!t)return null;
  logAllocation('المسار السريع: تذكرة');step('الرفع');if(!quiet)message('نرفع الصوت…');
  const id=await fastSubmit(t,payload,out,signal,model);
  step('المعالجة');if(!quiet)message('جاري إزالة الموسيقى…');
  return fastPoll(t.endpoint,id,out,signal,{patient});
 }
 // Music removal on this device first (WebGPU). Returns true when it delivered the result; on
 // anything else (unsupported, long, slow, a failure) it returns false and the quick engine runs.
 // Where each music removal ran and why, so every device and browser shows up in the reports.
 let deviceWhy='',deviceGpu='';
 const route=(where,extra='')=>{try{const took=runStart?Math.round((Date.now()-runStart)/1000):0;mediaSeconds(file).then(m=>report('route',{tool:toolKey,message:where+' · '+(deviceWhy||'-').slice(0,120),stage:deviceGpu.slice(0,100),log:'media '+Math.round(m)+'s · took '+took+'s · '+(file?.size?sizeMB(file.size):'')+(extra?' · '+extra:'')}));}catch{}};
 // Android can take back a page's access to a picked file (often one picked from a gallery or
 // shared from another app). Nothing can read it again then, so the run stops with a clear ask
 // instead of trying the next engine with a file it cannot read either.
 const unreadable=e=>e?.name==='NotReadableError'||/could not be read|NotReadable/i.test(String(e?.message||e));
 const unreadableError=()=>{report('unreadable',{tool:toolKey,message:'الجوال قفل الوصول للملف',log:(file?.name?.split('.').pop()?.toLowerCase().slice(0,8)||'')+' · '+(file?sizeMB(file.size):'')});return Error('الجوال قفل الوصول للملف. اختره مرة ثانية واضغط ابدأ.');};
 async function readable(f){try{await f.slice(0,1).arrayBuffer();}catch(e){if(unreadable(e))throw unreadableError();}}
 async function deviceFirst(plan,signal,media=0){
  if(plan.mux&&plan.mux.video.size>150*1048576){deviceWhy='فيديو كبير ('+sizeMB(plan.mux.video.size)+'): السيرفر يفصل ويركّب';logAllocation(deviceWhy);return{done:false};}
  deviceWhy='';deviceGpu='';
  const skip=(why,log)=>{deviceWhy=why;logAllocation('الفصل في الجهاز: '+log+' · نروح للسريع');return{done:false};};
  // iPhones and iPads: tested slower than the clip itself, and Safari closes the page when memory runs short.
  if(isIOS())return skip('آيفون/آيباد: مباشرة للسريع','آيفون/آيباد');
  const crash=takeCrash();if(crash){markSlow(undefined,30);report('device',{tool:toolKey,message:'الصفحة انقفلت أثناء الفصل في الجهاز في المرة السابقة',stage:String(crash.gpu||'').slice(0,100),log:JSON.stringify(crash)});return skip('انقفلت الصفحة في المرة السابقة','الصفحة انقفلت في المرة السابقة');}
  let sup;try{sup=await deviceSupport();}catch{return skip('support-check-failed','تعذر الفحص');}
  deviceGpu=sup.gpu||'';if(!sup.ok)return skip('غير مدعوم: '+sup.why,'غير مدعوم: '+sup.why);
  if(markedSlow())return skip('الجهاز بطيء (محفوظ من تجربة سابقة)','الجهاز بطيء (محفوظ)');
  // Some containers (mkv, say) do not report their length here; the decoded audio tells it below.
  // A phone that can separate takes clips up to 10 minutes; a longer one goes to Colab directly.
  if(media>DEVICE_MAX_SECONDS){deviceWhy='المدة '+Math.round(media)+' ث (أطول من حد الجهاز 10 د): Modal';logAllocation('جهازك يفصل حتى 10 دقائق؛ المقطع أطول · السيرفر (Modal)');return{done:false};}
  startRail([...(plan.extract?['تجهيز الصوت في جهازك']:[]),'تجهيز الأداة','المعالجة','التنزيل',...(plan.mux?['تركيب الفيديو في جهازك']:[])],'separate-device');const t0=performance.now();
  let audio=null,pcm=null,out=null,seconds=0;
  try{
   // The light audio is taken out of a video once; the quick engine and Colab reuse it if needed.
   let source=file;if(plan.extract){message('نطلع الصوت من الفيديو في جهازك…');audio=await extractAudio(file,p=>message('نطلع الصوت من الفيديو · '+p+'٪'));if(!audio)throw Error('NO_AUDIO');source=audio;}
   if(signal.aborted)throw new DOMException('Cancelled','AbortError');
   markRunning({gpu:deviceGpu,size:file.size,step:'decode'});
   message('نجهّز الصوت في جهازك…');pcm=await decodePCM(source);seconds=pcm.seconds;
   if(seconds>DEVICE_MAX_SECONDS)throw Error('TOO_LONG '+Math.round(seconds)+'s');
   logAllocation('الفصل في الجهاز · '+(deviceGpu||'GPU')+' · '+Math.round(seconds)+' ث صوت · '+secs(performance.now()-t0));
   step('تجهيز الأداة');const saved=await modelSaved();message(saved?'نجهّز الأداة…':'نجهّز الأداة في جهازك (مرة وحدة بس)…');
   markRunning({gpu:deviceGpu,seconds:Math.round(seconds),step:'model'});
   const p0=performance.now();await prepareSeparator(p=>message('نجهّز الأداة في جهازك (مرة وحدة بس) · '+Math.round(p*100)+'٪'));logAllocation('الفصل في الجهاز: الأداة جاهزة · '+(saved?'محفوظة':'تنزيل')+' · '+secs(performance.now()-p0));
   step('المعالجة');message('جاري إزالة الموسيقى…');const s0=performance.now();
   markRunning({gpu:deviceGpu,seconds:Math.round(seconds),step:'separate'});
   out=await separateOnDevice(pcm.left,pcm.right,{signal,onChunk:(d,t,per)=>rail?.eta.hintSeconds((t-d)*per+3)});pcm=null;
   clearRunning();await releaseSeparator();
   logAllocation('الفصل في الجهاز خلص · '+out.chunks+' جزء · '+secs(performance.now()-s0));
   step('التنزيل');message('نجهّز النتيجة…');const blob=await encodePCM(out.left,out.right,plan.mux?'m4a':plan.out);out=null;
   const info=await fastDeliver(blob,plan);report('device',{tool:toolKey,message:'فصل في الجهاز',log:'ok · '+Math.round(seconds)+'s audio · '+secs(performance.now()-t0)+' · '+deviceGpu+(info?' · '+info:'')});return{done:true};
  }catch(e){
   // Free everything this attempt held before the next engine starts.
   clearRunning();pcm=null;out=null;await releaseSeparator();
   if(signal.aborted)throw e;if(unreadable(e)){stopRail();throw unreadableError();}
   if(String(e?.message||'').startsWith('TOO_LONG')){stopRail();deviceWhy='المدة '+Math.round(seconds)+' ث (أطول من حد الجهاز 10 د): Modal';logAllocation('جهازك يفصل حتى 10 دقائق؛ المقطع أطول · السيرفر (Modal)');message('جاري التجهيز…');return{done:false,audio};}const why=String(e?.message||e).slice(0,160);if(why==='DEVICE_SLOW')markSlow();deviceWhy='توقف في الجهاز: '+why;
   logAllocation('الفصل في الجهاز توقف: '+why+' · نروح للسريع');stopRail();
   if(why!=='NO_AUDIO'&&!why.startsWith('TOO_LONG'))report('device',{tool:toolKey,message:why==='DEVICE_SLOW'?'الجهاز أبطأ من المقطع؛ تحوّل للسريع':'فشل الفصل في الجهاز؛ تحوّل للسريع',log:why+'\n'+deviceGpu+'\n'+[...allocationLog.children].slice(-8).map(li=>li.textContent).join('\n')});
   message('جاري التجهيز…');return{done:false,audio};
  }
 }

 // ---- Several clips at once: all on the server, saved one by one or together. ----
 // The phone only sends each file (in pieces) and takes the finished file back: the server takes
 // the sound out, removes the music and puts the clean sound back on the video. The job numbers
 // are kept on the phone, so after an upload the visitor can leave: opening the site again
 // collects what finished. Only a clip whose upload was cut off needs to be picked again.
 let batchCancel=false;
 const BATCH_WORDS={waiting:'بالانتظار',sent:'على السيرفر…',done:'✓ جاهز',failed:'ما زبط'};
 const pct=p=>Math.round(p*100)+'٪';
 function batchPlan(f,mode,fmt){const ext=f.name.split('.').pop().toLowerCase();if(!MEDIA_INPUTS.includes(ext)||!f.size||f.size>1024*1048576)return null;const audioOut=FAST_OUTS.includes(fmt)?fmt:'m4a';
  const video=isVideoName(f.name)&&!f.type.startsWith('audio/');
  return{ext,out:audioOut,video:video&&mode==='video'?(['mp4','mkv','mov'].includes(fmt)?fmt:'mp4'):''};}
 // MP4/MOV videos: send only the sound and rebuild the video here (see mp4-remux.js).
 // The phone reads each video into memory once (fast), so only one at a time.
 let heavy=Promise.resolve();const oneAtATime=fn=>{const run=heavy.then(fn,fn);heavy=run.catch(()=>{});return run;};
 const lightOK=(name,plan)=>/\.(mp4|m4v|mov)$/i.test(name)&&(!plan.video||plan.video==='mp4'||plan.video==='mov');
 const remuxExt=name=>/\.mov$/i.test(name)?'mov':'mp4';
 function askNotify(){try{if(globalThis.Notification?.permission==='default')Notification.requestPermission().catch(()=>{});}catch{}}
 async function notifyDone(text){try{if(!document.hidden||Notification?.permission!=='granted')return;const reg=await navigator.serviceWorker?.getRegistration?.();const opts={body:text,icon:'/apple-touch-icon.png',tag:'madar-batch',lang:'ar',dir:'rtl'};if(reg?.showNotification)await reg.showNotification('مدار الملفات',opts);else new Notification('مدار الملفات',opts);}catch{}}
 // Saving: the share sheet on iPhone/iPad (Save Video / Save to Files), a download elsewhere.
 const iosSave=()=>isIOS()&&!!navigator.canShare;
 async function saveAll(list){
  if(iosSave()){const files=list.map(r=>new File([r.blob],r.name,{type:r.blob.type||'video/mp4'}));
   try{if(navigator.canShare({files})){await navigator.share({files});return;}}catch(e){if(e?.name==='AbortError')return;}
   for(const r of list){try{await saveBlob(r.blob,r.name,r.url);}catch{}}return;}
  message('نجمع المقاطع في ملف واحد…');const zip=await zipBlobs(list.map(r=>({name:r.name,blob:r.blob})));const name='مدار - '+list.length+' مقاطع بدون موسيقى.zip';await saveBlob(zip,name);message('✓ انحفظ الملف المضغوط');
 }
 async function runBatch(signal,resumed=null,picked=null){
  let job=resumed;const files=picked||new Map();
  if(!job){
   const list=[...selectedFiles];
   if(list.length>BATCH_MAX)throw Error('اختر حتى '+BATCH_MAX+' مقاطع في المرة الوحدة');
   if(!grant)throw Error('اتصل بحساب Google أولًا، وبعدها ابدأ');
   askNotify();
   const mode=q('#colabMode').value,fmt=q('#colabOutputFormat').value;
   job={id:Date.now().toString(36),at:Date.now(),model:chosenModel(),items:list.map(f=>{const plan=batchPlan(f,mode,fmt);return{name:f.name,size:f.size,plan,state:plan?'waiting':'failed',why:plan?'':'صيغة غير مدعومة أو أكبر من 1 GB'};})};
   list.forEach((f,i)=>files.set(i,f));await clearJob();await saveJob(job);
   logAllocation('دفعة '+list.length+' مقاطع · '+(job.model==='precise'?'الدقيق':'السريع')+' · كل الشغل على السيرفر');
  }else logAllocation('نكمل دفعة سابقة: '+job.items.length+' مقاطع');
  batchCancel=false;const items=job.items,began=Date.now();
  bbStage('دفعة: الرفع',{files:items.length,mb:Math.round(items.reduce((n,it)=>n+it.size,0)/1048576)});
  const box=q('#colabResult');previewCleanup?.();previewCleanup=null;box.replaceChildren();
  const ol=document.createElement('ol');ol.className='batch-list';box.append(ol);
  const ready=new Map();
  const rows=items.map(it=>{const li=document.createElement('li'),b=document.createElement('b'),st=document.createElement('small');b.textContent=it.name;li.append(b,st);ol.append(li);return{li,st,b};});
  const mark=(i,text)=>{const it=items[i];rows[i].st.textContent=text||(it.state==='failed'&&it.why)||BATCH_WORDS[it.state];rows[i].li.className=it.state==='failed'?'bad':it.state==='done'?'ok':it.state==='waiting'?'':'busy';};
  const showSave=i=>{const r=ready.get(i);if(!r||rows[i].li.querySelector('button'))return;const btn=document.createElement('button');btn.type='button';btn.className='batch-save';btn.textContent='حفظ';btn.onclick=()=>saveBlob(r.blob,r.name,r.url).catch(()=>{});rows[i].li.append(btn);};
  items.forEach((_,i)=>mark(i));
  const count=s=>items.filter(it=>it.state===s).length,save=()=>saveJob(job);
  const fail=(i,why,err)=>{items[i].state='failed';items[i].why=why;mark(i);save();report('tool',{tool:toolKey,message:'دفعة: مقطع ما زبط · '+why,code:String(err?.message||err||'').slice(0,60),log:'clip '+(i+1)+'/'+items.length+' · '+sizeMB(items[i].size)+' · '+(isVideoName(items[i].name)?'video':'audio')+' · '+(job.model==='precise'?'precise':'fast')+' · sent '+(items[i].up?.sent||0)+' pieces\n'+[...allocationLog.children].slice(-15).map(li=>li.textContent).join('\n')});};
  const progress=()=>message('إزالة الموسيقى من '+items.length+' مقاطع · جاهز '+count('done')+(count('failed')?' · ما زبط '+count('failed'):'')+' · '+clockText((Date.now()-began)/1000)+(count('waiting')===0&&count('sent')?' · ✓ انرفعت كلها، تقدر تطلع من التطبيق وترجع لها بعدين':''));
  const ticker=setInterval(progress,1000);progress();
  const stop=()=>{if(signal.aborted)throw new DOMException('Cancelled','AbortError');};
  const receiving=[];
  const waitingVideo=new Map();
  const deliver=(i,blob,outExt,kind)=>{const it=items[i];const name=processedName(it.name,outExt,'separate',{mode:kind,outputFormat:outExt});
   const res=onResult(blob,name,kind);ready.set(i,{blob,name,url:res?.url});it.state='done';it.kind=kind;mark(i,kind==='audio'&&it.plan.video?'✓ جاهز (الصوت بس)':'');showSave(i);save();
   logAllocation('دفعة: مقطع '+(i+1)+' جاهز · '+kind+' · '+sizeMB(blob.size)+(it.removed?' · '+it.removed:''));};
  const finishLight=async(i,r,f)=>{const it=items[i];try{mark(i,'نركّب الصوت على الفيديو…');const video=await oneAtATime(()=>replaceAudio(f,r.blob));it.remux='ok';deliver(i,video,remuxExt(f.name),'video');}catch(e){it.remux='failed: '+String(e?.message||e).slice(0,80);logAllocation('دفعة: تركيب الفيديو في الجهاز ما زبط · '+it.remux);deliver(i,r.blob,'m4a','audio');}};
  const receive=i=>{const it=items[i];receiving.push((async()=>{
   try{const t0=Date.now();const r=await receiveFile(it.call.endpoint,it.call.id,signal,{patient:true,dropOnAbort:()=>batchCancel,
     onStage:s=>mark(i,s==='queued'?'ينتظر دوره على السيرفر…':s==='running'?'تنفصل على السيرفر…':'ننزّله…'),onProgress:p=>mark(i,'ننزّله… '+pct(p))});
    it.removed=r.removed;it.took=Math.round((Date.now()-t0)/1000);
    // Only the sound went up: put the clean sound back on the original video here (instant).
    if(it.light&&it.plan.video){const f=files.get(i);if(!f){waitingVideo.set(i,r);it.state='sent';mark(i,'✓ انفصل · نحتاج الفيديو الأصلي');return;}await finishLight(i,r,f);return;}
    deliver(i,r.blob,r.ext||it.plan.out,r.kind==='video'?'video':'audio');
   }catch(e){if(signal.aborted)throw e;const m=String(e?.message||'');fail(i,m==='TOO_LONG'?'أطول من 25 دقيقة؛ افصله لحاله':m.includes('EXPIRED')||m.includes('GONE')?'انتهت مدته على السيرفر':'ما زبط',e);}
  })());};
  try{
   // Clips already on the server (an earlier visit): collect them.
   items.forEach((it,i)=>{if(it.state==='sent')receive(i);});
   // Send the rest, two at a time; each one is collected as soon as it is on the server.
   const toSend=items.map((it,i)=>i).filter(i=>items[i].state==='waiting'&&files.has(i));let next=0;
   const sender=async()=>{while(next<toSend.length){const i=toSend[next++],it=items[i],f=files.get(i);stop();
    try{
     const media=await mediaSeconds(f);if(media>MODAL_MAX_SECONDS){fail(i,'أطول من 25 دقيقة؛ افصله لحاله');continue;}
     if(!it.up?.upload){mark(i,'نجهز…');const t=await fastTicketFor(signal);if(!t){fail(i,'السيرفر مو متاح الحين');continue;}it.up={endpoint:t.endpoint,ticket:t.ticket};}
     // A video sends only its sound (read straight from the file, a few seconds); the whole
     // video goes up only when its sound cannot be read that way.
     let send=f,opts={ext:it.plan.ext,out:it.plan.out,video:it.plan.video,model:job.model};
     if(isVideoName(f.name)&&lightOK(f.name,it.plan)&&(it.light!==false)){try{mark(i,'نطلع الصوت…');const a0=performance.now();send=await oneAtATime(()=>extractAAC(f,p=>mark(i,'نطلع الصوت… '+pct(p))));it.light=true;opts={ext:'aac',out:it.plan.video?'m4a':it.plan.out,video:'',model:job.model};logAllocation('دفعة: مقطع '+(i+1)+' صوته '+sizeMB(send.size)+' في '+secs(performance.now()-a0));if(performance.now()-a0>15000)report('tool',{tool:toolKey,message:'دفعة: استخراج الصوت بطيء',log:'clip '+(i+1)+' · '+sizeMB(f.size)+' → '+sizeMB(send.size)+' in '+secs(performance.now()-a0)});}catch(e){if(unreadable(e))throw e;it.light=false;it.lightWhy=String(e?.message||e).slice(0,80);logAllocation('دفعة: مقطع '+(i+1)+' ما قدرنا نطلع صوته هنا ('+String(e?.message||e).slice(0,60)+')، نرفع الفيديو كامل');}}
     if(it.up.light!==undefined&&it.up.light!==!!it.light){it.up={endpoint:it.up.endpoint,ticket:it.up.ticket};}it.up.light=!!it.light;
     mark(i,'نرفعه… 0٪');const u0=performance.now();
     const id=await sendToServer(it.up.endpoint,it.up.ticket,send,opts,signal,{state:it.up,onProgress:p=>mark(i,'نرفعه… '+pct(p)),onState:()=>save()});
     logAllocation('دفعة: مقطع '+(i+1)+' انرفع · '+sizeMB(send.size)+(it.light?' (الصوت بس)':' (الفيديو كامل)')+' · '+secs(performance.now()-u0));
     it.call={endpoint:it.up.endpoint,id};it.state='sent';mark(i);await save();receive(i);
    }catch(e){if(signal.aborted)throw e;const m=String(e?.message||'');fail(i,unreadable(e)?'الجوال قفل الوصول للملف؛ اختره مرة ثانية':m==='TICKET'?'السيرفر رفض الطلب':m==='TOO_LARGE'?'المقطع أكبر من 1 GB':'ما انرفع (الاتصال)',e);}
   }};
   await Promise.all([sender(),sender(),sender(),sender()]);
   bbStage('دفعة: الفصل على السيرفر');progress();
   await Promise.all(receiving);
   // After the page was closed: clips not sent yet, and clean sounds waiting for their video.
   const needs=items.map((it,i)=>i).filter(i=>(items[i].state==='waiting'&&!files.has(i))||waitingVideo.has(i));
   if(needs.length){
    const choice=await askAgain(box,needs.map(i=>items[i]),signal);
    if(choice){const found=matchFiles(items,choice);let fresh=false;for(const [i,f] of found)if(!files.has(i)){files.set(i,f);if(items[i].state==='waiting')fresh=true;}
     for(const [i,r] of waitingVideo){const f=files.get(i);if(f)await finishLight(i,r,f);}
     if(fresh){clearInterval(ticker);return runBatch(signal,job,files);}}
    for(const [i,r] of waitingVideo)if(items[i].state!=='done')deliver(i,r.blob,'m4a','audio');
    for(const i of needs)if(items[i].state==='waiting')fail(i,'ما انرفع؛ افصله لحاله');
   }
   const done=items.map((it,i)=>i).filter(i=>items[i].state==='done');
   report('route',{tool:toolKey,message:'دفعة Modal (السيرفر يركّب الفيديو)'+(job.model==='precise'?' · الدقيق':'')+(resumed?' · مكمّلة':''),log:'files '+items.length+' · ok '+done.length+' · took '+Math.round((Date.now()-began)/1000)+'s\n'+items.map((it,i)=>(i+1)+') '+it.state+' · '+sizeMB(it.size)+(it.kind?' · '+it.kind:'')+(it.light?' · sound only':it.light===false?' · whole video ('+(it.lightWhy||'?')+')':'')+(it.remux?' · remux '+it.remux:'')+(it.removed?' · '+it.removed:'')+(it.took?' · '+it.took+'s':'')+(it.why?' · '+it.why:'')).join('\n')});
   await clearJob();
   if(!done.length)throw Error('ما قدرنا نفصل ولا مقطع من الدفعة؛ جرّبها مرة ثانية أو افصل كل مقطع لحاله');
   if(disposed)return;
   const list=done.filter(i=>ready.has(i)).map(i=>ready.get(i));
   const all=document.createElement('button');all.type='button';all.className='button full';
   all.textContent=iosSave()?'⬇ حفظ الكل ('+list.length+')':'⬇ حفظ الكل في ملف واحد ('+sizeMB(list.reduce((n,r)=>n+r.blob.size,0))+')';
   all.onclick=()=>saveAll(list).catch(e=>message('ما قدرنا نحفظ: '+(e?.message||e)));
   if(list.length)box.prepend(all);
   const text='اكتمل '+done.length+' من '+items.length+' في '+clockText((Date.now()-began)/1000)+' دقيقة'+(count('failed')?'. اللي ما زبطت تقدر تفصلها لحالها':'')+'. كل مقطع محفوظ بعد في «ملفاتي».';
   message(text);notifyDone('خلصت '+done.length+' مقاطع بدون موسيقى ✓ افتح مدار واحفظها');
  }catch(e){if(signal.aborted&&batchCancel){for(const it of items)if(it.state==='sent')fetch(it.call.endpoint+'/cancel/'+encodeURIComponent(it.call.id),{method:'POST',keepalive:true}).catch(()=>{});await clearJob();}throw e;}
  finally{clearInterval(ticker);}
 }
 // Ask for the same clips again after the page was closed; resolves with the picked files, or
 // null to go on without them.
 function askAgain(box,missing,signal){return new Promise(resolve=>{
  const wrap=document.createElement('div');wrap.className='batch-again';
  const p=document.createElement('p');p.textContent='الصفحة انقفلت قبل ما يكمل رفع هذي المقاطع. اختر نفس المقاطع مرة ثانية ونكمل من مكان ما وقفنا:';
  const ul=document.createElement('ul');for(const it of missing){const li=document.createElement('li');li.textContent=it.name;ul.append(li);}
  const pick=document.createElement('button');pick.type='button';pick.className='button';pick.textContent='اختر نفس المقاطع';
  const skip=document.createElement('button');skip.type='button';skip.className='button secondary';skip.textContent='كمّل بدونها';
  const input=document.createElement('input');input.type='file';input.multiple=true;input.accept='audio/*,video/*';input.hidden=true;
  const done=v=>{wrap.remove();resolve(v);};
  pick.onclick=()=>input.click();input.onchange=()=>done([...input.files]);skip.onclick=()=>done(null);signal.addEventListener('abort',()=>done(null),{once:true});
  wrap.append(p,ul,pick,skip,input);box.append(wrap);message('نحتاج المقاطع الأصلية مرة ثانية');
 });}
 async function resumeBatch(){const saved=await loadJob().catch(()=>null);if(!saved||saved.saved||disposed||busy)return;if(saved.items?.some(it=>it.plan&&!('ext' in it.plan))){await clearJob();return;}
  task(signal=>runBatch(signal,saved),{lazyGrant:true});}
 // A video goes to the server whole (in pieces) and comes back finished: no audio extraction and
 // no video assembly on the phone, which is what ran phones out of memory.
 async function serverWhole(f,plan,signal){
  const t=await fastTicketFor(signal);if(!t)return null;
  const ext=f.name.split('.').pop().toLowerCase(),video=plan.mux?plan.mux.ext:'';
  // MP4/MOV: only the sound goes up (read straight from the file in seconds) and the clean sound
  // is put back on the original video here, instantly. Otherwise the whole video goes up.
  let light=null,lightWhy='';
  if(lightOK(f.name,{video})){try{step('الرفع');message('نطلع الصوت من الفيديو…');const a0=performance.now();light=await extractAAC(f,p=>message('نطلع الصوت من الفيديو… '+Math.round(p*100)+'٪'));lightWhy='sound '+sizeMB(light.size)+' read in '+secs(performance.now()-a0);}catch(e){if(unreadable(e))throw e;lightWhy='sound not readable here ('+String(e?.message||e).slice(0,60)+')';light=null;}}
  const send=light||f;
  step('الرفع');message('نرفع '+(light?'الصوت':'المقطع')+'… 0٪');const u0=performance.now();
  const id=await sendToServer(t.endpoint,t.ticket,send,light?{ext:'aac',out:video?'m4a':plan.out,video:'',model:plan.model}:{ext,out:plan.out,video,model:plan.model},signal,{onProgress:p=>message('نرفع '+(light?'الصوت':'المقطع')+'… '+Math.round(p*100)+'٪')});
  const upTook=secs(performance.now()-u0);logAllocation('المسار السريع: رفع '+(light?'الصوت':'المقطع كامل')+' '+sizeMB(send.size)+' · '+upTook);
  step('المعالجة');message('جاري إزالة الموسيقى على السيرفر…');const s0=performance.now();
  const r=await receiveFile(t.endpoint,id,signal,{onStage:st=>{if(st==='queued')message('ننتظر كرت فاضي على السيرفر…');else if(st==='running')message('جاري إزالة الموسيقى على السيرفر…');else{step('التنزيل');message('ننزّل النتيجة…');}},onProgress:p=>message('ننزّل النتيجة… '+Math.round(p*100)+'٪')});
  let blob=r.blob,kind=r.kind==='video'?'video':'audio',outExt=r.ext||plan.out,remux='';
  if(light&&video){try{const m0=performance.now();blob=await replaceAudio(f,r.blob);kind='video';outExt=remuxExt(f.name);remux='remux ok '+secs(performance.now()-m0);}catch(e){remux='remux failed: '+String(e?.message||e).slice(0,80);kind='audio';outExt='m4a';message('ما قدرنا نركّب الفيديو؛ هذا الصوت النظيف جاهز للحفظ.');}}
  logAllocation('المسار السريع خلص · '+kind+' · '+sizeMB(blob.size)+(r.removed?' · '+r.removed:''));
  await showServerResult(blob,outExt,kind);
  return [lightWhy,'sent '+(light?'sound ':'whole ')+sizeMB(send.size)+' in '+upTook,r.removed,'server '+secs(performance.now()-s0),remux,'out '+kind+' '+outExt+' '+sizeMB(blob.size)].filter(Boolean).join(' · ');
 }
 async function showServerResult(blob,outExt,outKind){
  const name=processedName(file?.name,outExt,'separate',outKind==='video'?{mode:'video',outputFormat:outExt}:{mode:'audio',outputFormat:outExt});const result=onResult(blob,name,outKind);if(disposed)return;
  if(inlineURL)URL.revokeObjectURL(inlineURL);inlineURL=URL.createObjectURL(blob);const box=q('#colabResult');box.replaceChildren();previewCleanup?.();previewCleanup=await renderResultPreview(box,{blob,url:result?.url||inlineURL,name});if(disposed){previewCleanup?.();return;}
  renderChain(box,blob,name,null);const took=rail?(Date.now()-rail.began)/1000:0;stopRail();message('اكتمل'+(took?' في '+clockText(took)+' دقيقة':''));
 }
 async function fastDeliver(blob,plan){
  let outExt=plan.out,outKind='audio',muxNote=plan.mux?'':'audio out';const removed=blob.madar||'';
  if(plan.mux&&muxTooBig(plan.mux.video.size)){muxNote='mux skipped (too big for this phone)';message('الفيديو كبير على ذاكرة جوالك، فبنعطيك الصوت النظيف بس');}else if(plan.mux){step('تركيب الفيديو في جهازك');bbStage('تركيب الفيديو في جهازك',{videoMb:Math.round(plan.mux.video.size/1048576)});message('نركّب الصوت النظيف على الفيديو الأصلي في جهازك…');const clean=blob.size,m0=performance.now();try{blob=await muxAudio(plan.mux.video,blob,plan.mux.ext,p=>message('نركّب الصوت النظيف على الفيديو · '+p+'٪'));outExt=plan.mux.ext;outKind='video';muxNote='mux ok '+secs(performance.now()-m0)+' · video '+sizeMB(plan.mux.video.size)+' + clean '+sizeMB(clean)+' → '+sizeMB(blob.size);}catch(e){muxNote='mux failed: '+String(e?.message||e).slice(0,120);message('ما قدرنا نركّب الفيديو في هذا الجهاز؛ هذا الصوت النظيف جاهز للحفظ.');}}
  const name=processedName(file?.name,outExt,'separate',outKind==='video'?{mode:'video',outputFormat:outExt}:{mode:'audio',outputFormat:outExt});const result=onResult(blob,name,outKind);if(disposed)return;
  if(inlineURL)URL.revokeObjectURL(inlineURL);inlineURL=URL.createObjectURL(blob);const box=q('#colabResult');box.replaceChildren();previewCleanup?.();previewCleanup=await renderResultPreview(box,{blob,url:result?.url||inlineURL,name});if(disposed){previewCleanup?.();return;}
  renderChain(box,blob,name,null);const took=rail?(Date.now()-rail.began)/1000:0;stopRail();message('اكتمل'+(took?' في '+clockText(took)+' دقيقة':''));
  return [removed,muxNote,'out '+outKind+' '+outExt].filter(Boolean).join(' · ');
 }
 // After a download: send the clip straight into another tool. When the clip is still in the
 // user's Drive, Colab tools take it from there, so nothing is uploaded again.
 function renderChain(box,blob,name,cloudCopy){
  const shown=mountNextSteps(box,{blob,name,from:taskSpec?.id||toolKey,onOpen,onRecipe,available:toolExists});if(shown&&cloudCopy)driveReady.set(readyKey(shown.file),cloudCopy);
 }
 function showPlatformAccessHelp(state){
  q('#colabPlatformHelp')?.remove();if(!downloadMode||!['PLATFORM_VERIFICATION','LOGIN_REQUIRED','DRM','PLATFORM_NETWORK'].includes(state.code))return;
  const help=document.createElement('section');help.id='colabPlatformHelp';help.className='notice';const title=document.createElement('h3');let yt=false;try{yt=/(^|\.)(youtube\.com|youtu\.be)$/i.test(new URL(downloadURL(job?.config?.url||q('#colabLink').value)).hostname);}catch{}
  title.textContent=state.code==='DRM'?'المقطع محمي':state.code==='LOGIN_REQUIRED'?'المقطع يحتاج تسجيل دخول':(yt?'يوتيوب ما سمح بالتحميل هالمرة':'المنصة ما سمحت بالتحميل هالمرة');const note=document.createElement('p');
  note.textContent=state.code==='DRM'?'استخدم خيار الحفظ الذي توفره المنصة أو نسخة أصلية تملكها.':state.code==='LOGIN_REQUIRED'?'هذا المقطع خاص أو يحتاج حساب في المنصة، فما نقدر نحمّله.':'المنصة طلبت تتأكد إن الطلب مو من برنامج آلي، وهذا يصير أحيانًا مع خوادم التحميل. جرّب بعد شوي، ولو المقطع عندك في جهازك تقدر ترفعه مباشرة في الأداة اللي تبيها.';help.append(title,note);
  let link;try{link=downloadURL(job?.config?.url||q('#colabLink').value);}catch{return;}
  const open=document.createElement('a');open.className='button secondary full';open.textContent='فتح المقطع في منصته';open.href=link;open.target='_blank';open.rel='noopener noreferrer';help.append(open);
  const detail=document.createElement('p');detail.className='micro';detail.textContent='تفويض Google هنا خاص بـColab. لا نطلب ملفات دخول حسابك أو نرسلها إلى خدمات تحميل أخرى.';help.append(detail);q('#colabError').after(help);
 }
 function showContentReview(state){
  if(state.code!=='CONTENT_REVIEW_REQUIRED')return;
  q('#colabError').dataset.kind='review';q('#colabReview')?.remove();const box=document.createElement('section');box.id='colabReview';box.className='notice';const heading=document.createElement('h3');heading.textContent='تعذّر عرض اللقطة';const text=document.createElement('p');text.textContent='تعذّر عرض هذه النتيجة بعد مراجعة المحتوى. يمكنك تعديل وصف المشهد وبدء لقطة جديدة.';const edit=document.createElement('button');edit.className='button secondary full';edit.textContent='مراجعة وصف المشهد';edit.onclick=()=>{const input=q('#cloud-prompt');input?.scrollIntoView({block:'center',behavior:'smooth'});input?.focus();};box.append(heading,text);const review=state.diagnostic?.review;if(Number.isInteger(review?.firstFlaggedFrame)&&Number.isInteger(review?.timestampMs)){const detail=document.createElement('p');detail.id='colabReviewTiming';detail.textContent=`أول إطار أوقفه الفحص: ${review.firstFlaggedFrame}، عند ${(review.timestampMs/1000).toFixed(2)} ثانية. هذا توقيت الإطار، وليس تفسيرًا لمحتواه.`;q('#colabSupport').append(detail);}box.append(edit);q('#colabError').after(box);message('اكتمل التوليد؛ أوقف الفحص تسليم النتيجة. يمكنك مراجعة الوصف.');
 }
 function showDiagnostic(state){if(disposed)return;const previous=q('#colabDiagnostic');previous?.remove();const box=document.createElement('div');box.id='colabDiagnostic';const value=JSON.stringify({code:state.code||'LEGACY_ERROR',diagnostic:state.diagnostic||{note:'هذه نتيجة من المحرك السابق؛ التشغيل التالي يستخدم التشخيص المفصل'}},null,2);const text=document.createElement('pre');text.dir='ltr';text.textContent=value;const copy=document.createElement('button');copy.className='button secondary';copy.textContent='نسخ تفاصيل الدعم';copy.onclick=()=>navigator.clipboard.writeText(value).then(()=>copy.textContent='نُسخ التشخيص').catch(()=>copy.textContent='حدد النص وانسخه');box.append(text,copy);q('#colabSupport').hidden=false;q('#colabSupport').append(box);if(taskSpec&&!['CONTENT_REVIEW_REQUIRED','CONTENT_REVIEW_ERROR'].includes(state.code))showRetry();}
 function showRetry(){
  const retry=document.createElement('button');retry.className='button secondary full';retry.textContent=taskSpec.noFile?'إعادة المحاولة في الجلسة نفسها':'إعادة المحاولة من الملف المرفوع — دون رفع جديد';retry.onclick=()=>task(async signal=>{
   if(!q('#colabConsent').checked)throw Error('فعّل الموافقة أولًا');let config=job.config||await api('config',{runtime:job.runtime},signal);config={...config};if(!taskSpec.noFile)config.parentJob=config.parentJob||job.jobId;
   for(const f of taskSpec.fields){if(f.type==='file')continue;const input=q('#cloud-'+f.id);if(input&&!(config.task==='asr'&&f.id==='operation'&&['translate','burn','translateburn'].includes(config.operation)))config[f.id]=input.value;}
   config=validateCloudConfig(config);await acquireSession(q('#colabGPU').value,signal);job.config=config;remember(job);retry.remove();q('#colabDiagnostic')?.remove();await runJob({runtime:job.runtime,kernel:job.kernel,...config},signal);await monitor(signal);
  });retry.id='colabRetry';q('#colabError').after(retry);
 }
 async function monitor(signal){await waitRuntime(signal);let seen='',lastEvent=0;for(;;){const state=await api('status',{runtime:job.runtime},signal);if(Array.isArray(state.events)){for(const ev of state.events){if(!(ev?.t>lastEvent))continue;lastEvent=ev.t;const at=new Date(ev.t*1000);logAllocation('Colab '+at.toTimeString().slice(0,8)+'.'+Math.floor(at.getMilliseconds()/100)+' · '+String(ev.s)+' · '+String(ev.m||'').slice(0,140));}}else{const key=state.state+'|'+String(state.message||'').replace(/[\d٠-٩.,٪%]+/g,'#');if(key!==seen){seen=key;logAllocation('Colab · '+state.state+' · '+String(state.message||'').slice(0,110));}}if(job.state!==state.state){job.state=state.state;remember(job);}if(['queued','waiting','setup','gpu'].includes(state.state))step('تجهيز الأداة');else if(['separating','processing','downloading'].includes(state.state))step('المعالجة');message(state.message);if((state.service?.state==='page-disconnected'||state.service?.heartbeat&&Date.now()/1000-state.service.heartbeat>90)&&!['done','error','waiting'].includes(state.state))throw Error('توقف عامل المعالجة؛ يمكنك إعادة تشغيل الأداة بنفس الجلسة دون حذف نماذجها · WORKER_STOPPED');if(state.state==='done'){if((state.task||'separate')!==toolKey)throw Error('رُفضت نتيجة لا تخص هذه الأداة؛ افتح الأداة الأصلية لاسترجاعها');await download(state,signal);return;}if(state.state==='error'){message('توقفت هذه العملية؛ الجلسة محفوظة ويمكن إعادة المحاولة.');showDiagnostic(state);showPlatformAccessHelp(state);showContentReview(state);const failure=Error(state.message);failure.code=state.code;throw failure;}if(state.state==='waiting'||state.state==='queued'){message('انتظار عامل الجلسة المشتركة؛ لا يُعاد رفع الملف…');await runJob({runtime:job.runtime,...(job.kernel?{kernel:job.kernel}:{}),...(job.config||{})},signal);}await pause(6000,signal);}}


 function renderCaptionNext(state){
  const next=document.createElement('section');next.className='caption-next';const title=document.createElement('h3');title.textContent='النص الناتج';const plain=document.createElement('textarea');plain.className='transcript-output';plain.dir='auto';plain.readOnly=true;try{plain.value=cuesFrom(state.preview.srt).map(c=>c.text).join('\n');}catch{plain.value=state.preview.srt;}plain.setAttribute('aria-label','النص الناتج');next.append(title,plain);
  if(state.preview.truncated){const note=document.createElement('p');note.textContent='معاينة مختصرة؛ ملفات النص الكاملة متاحة للحفظ.';next.append(note);}
  if(state.captions?.chunks?.length){const save=document.createElement('button');save.className='button secondary full';save.textContent='حفظ ملفات التفريغ والترجمة كاملة';const runtime=job.runtime,jobId=job.jobId;save.onclick=()=>task(async signal=>{const parts=await downloadParts(state.captions,(i,s)=>apiPart(runtime,jobId,toolKey,i,s,'captions'),{signal,onProgress:p=>message('حفظ ملفات النص · '+Math.round(p.percent)+'٪')});const r=onResult(new Blob(parts,{type:'application/zip'}),processedName(job.config?.sourceName||file?.name,'zip','asr',job.config||{}),'subtitle');const a=document.createElement('a');a.href=r.url;a.download=r.name;a.click();});next.append(save);}
  const timed=document.createElement('details');timed.innerHTML='<summary>مراجعة التوقيت وتعديل النص</summary>';const editor=document.createElement('textarea');editor.className='transcript-output';editor.dir='auto';editor.maxLength=200000;editor.value=state.preview.srt;timed.append(editor);next.append(timed);
  if((/Burn$/.test(job.config?.operation||'')||job.config?.operation==='burn')&&!state.preview.truncated){const apply=document.createElement('button');apply.className='button secondary full';apply.textContent='إعادة تصدير الفيديو بالنص والتنسيق المعدّل';apply.onclick=()=>task(async signal=>{const previous=job.config;const config=validateCloudConfig({...previous,parentJob:previous.parentJob||job.jobId,operation:'burn',subtitles:editor.value,...captionEditor.config()});await acquireSession(q('#colabGPU').value,signal);job.config=config;remember(job);await runJob({runtime:job.runtime,kernel:job.kernel,...config},signal);await monitor(signal);});next.append(apply);}
  q('#colabResult').append(next);
 }

 async function chooseReplacement(signal){
  const safe=evictionCandidates(sessions.list(),toolKey);if(sessionPolicy==='auto')return safe[0]||null;const candidates=sessions.list().filter(j=>j.kind!==toolKey&&j.allocated);
  if(!candidates.length)return null;
  return new Promise(resolve=>{const box=document.createElement('section');box.className='notice';const title=document.createElement('p');title.textContent='رفضت Google المورد. اختر جلسة لإغلاقها وحذف ملفاتها والمحاولة مرة أخرى بنفس GPU؛ إغلاق عملية تعمل سيوقفها؛ قد يستمر الرفض إذا لم يتوفر المورد.';box.append(title);const finish=value=>{signal.removeEventListener('abort',abort);box.remove();resolve(value);};const abort=()=>finish(null);signal.addEventListener('abort',abort,{once:true});for(const j of candidates){const b=document.createElement('button');b.className='button secondary full';b.textContent='إنهاء '+(cloudCatalog.find(t=>t.task===j.kind)?.title||j.kind)+' · '+j.gpu+(!['done','error'].includes(j.state)?' · إيقاف العملية وحذف ملفاتها':' · حذف ملفات الجلسة')+' ثم المحاولة';b.onclick=()=>finish(j);box.append(b);}const cancel=document.createElement('button');cancel.className='text-btn';cancel.textContent='الاحتفاظ بالجلسات وإلغاء المحاولة';cancel.onclick=()=>finish(null);box.append(cancel);q('#colabProgress').after(box);if(signal.aborted)finish(null);});
 }
 // One Colab session for the whole site (free accounts allow only one): a new tool continues in
 // the open session when it is idle and has the GPU this tool needs; otherwise every other
 // session is closed first. A session with a job still running is never closed silently.
 let closedAt=0,replacedOnce=false;
 async function adoptOrCloseOthers(engine,signal){
  const others=sessions.list().filter(j=>j.tool!==toolKey&&j.runtime);if(!others.length)return false;
  for(const other of others){
   let state=null;try{const st=await rawAPI('status',{runtime:other.runtime,jobId:other.jobId,tool:other.tool},signal,0);const stopped=st.service?.state==='page-disconnected'||st.service?.heartbeat&&Date.now()/1000-st.service.heartbeat>90;state=stopped?'done':st.state;}catch(e){if(signal.aborted)throw e;}
   if(state&&!['done','error','waiting'].includes(state)){const title=cloudCatalog.find(t=>t.task===other.tool)?.title||(other.tool==='separate'?'إزالة الموسيقى':other.tool);throw Error('فيه عملية شغالة في «'+title+'». انتظرها تخلص أو افتحها واضغط «إنهاء الجلسة»، وبعدها ارجع هنا.');}
   const fits=state&&other.allocated&&(other.gpu===engine||cpuOK)&&(!wantsHighMemory()||other.highMemory)&&!job;
   if(fits){sessions.set(other.tool,null);job={...other,kind:toolKey};delete job.tool;job.takeover=true;job.adopted=true;remember(job);continue;}
   message('نقفل جلستك السابقة عشان نفتح جلسة لهذه الأداة…');closedAt=Date.now();sessions.clearRuntime(other.runtime);observedRuntimes=observedRuntimes.filter(n=>n!==other.runtime);try{await rawAPI('stop',{runtime:other.runtime},signal,0);}catch(e){if(signal.aborted)throw e;}
  }
  updateSessionPanel();return !!job;
 }
 async function forgetSession(signal){const ended=job?.runtime;job=null;remember(null);if(!ended)return;sessions.clearRuntime(ended);observedRuntimes=observedRuntimes.filter(n=>n!==ended);try{await rawAPI('stop',{runtime:ended},signal,0);}catch{}}
 const cpuOK=downloadMode||!!taskSpec?.cpu||!!taskSpec?.cpuFallback;
 const cpuNotice=()=>{q('#colabCpuNote')?.remove();const note=document.createElement('p');note.id='colabCpuNote';note.className='notice cpu-note';note.textContent='كروت الشاشة عند Google مشغولة الحين، فحوّلنا شغلك تلقائيًا على المعالج عشان ما تنتظر. هذي الأداة تمشي عليه بشكل ممتاز 👌';q('#colabError').before(note);logAllocation('تحويل تلقائي إلى CPU');};
 async function acquireSession(engine,signal){
  q('#colabCpuNote')?.remove();if(!job&&account&&engine!=='CPU'&&cpuOK&&!eligibleGPU(engine,account)&&account.cpu){engine='CPU';cpuNotice();}
  if(!job&&account&&(!eligibleGPU(engine,account)))throw Error('المورد المختار '+engine+' غير مؤهل حاليًا؛ اختر موردًا آخر يدويًا. لم نطلب A100 بدلًا عنه.');
  // A request Google never finished assigning (page left, cancelled) is withdrawn and asked again:
  // left alone, Google assigns it later and that leftover session blocks the next request.
  if(job?.runtime&&!job.allocated){logAllocation('طلب سابق ما اكتمل عند Google؛ نلغيه ونطلب من جديد');await forgetSession(signal);}
  if(job?.runtime){
   // This tool's saved session: keep it if it is free and fits; if it does not fit (other GPU,
   // CPU, memory) close it and open the right one instead of asking the user to do it.
   await waitRuntime(signal);const previous=await api('status',{runtime:job.runtime},signal);
   const stopped=previous.service?.state==='page-disconnected'||previous.service?.heartbeat&&Date.now()/1000-previous.service.heartbeat>90;
   if(!['done','error','waiting'].includes(previous.state)&&!stopped)throw Error('هناك عملية تعمل في هذه الجلسة؛ استرجعها وانتظر نتيجتها قبل أداة جديدة');
   const fits=!(taskSpec&&!cpuOK&&job.gpu==='CPU')&&!(taskSpec?.gpus&&!taskSpec.gpus.includes(job.gpu))&&!(taskSpec?.highMemory&&!job.highMemory)&&!(!downloadMode&&!taskSpec&&job.gpu==='CPU')&&(!engine||job.gpu===engine||cpuOK);
   if(fits)message('نكمل في جلسة هذه الأداة '+(job.gpu||'Colab')+' والنماذج جاهزة…');
   else{message('الجلسة الحالية ما تناسب هذه الأداة؛ نقفلها ونفتح المناسبة…');await forgetSession(signal);}
   // One session for all tools: another tool's idle session is closed (a busy one stops us).
   if(job?.runtime)await adoptOrCloseOthers(engine,signal);
  }
  if(job?.runtime){/* kept */}else if(await adoptOrCloseOthers(engine,signal)){
   message('نكمل في جلستك المفتوحة '+(job.gpu||'Colab')+' بدل ما ننتظر جهاز جديد…');
  }else{
   // Sessions Madar opened earlier and lost track of (closed tab, failed run) still count toward
   // Google's limit and make it refuse a new one. Close them first.
   {const known=new Set(sessions.list().map(j=>j.runtime));const orphans=(account?.runtimes||[]).map(r=>r?.name).filter(n=>n&&!known.has(n));for(const n of orphans){logAllocation('جلسة مدار قديمة باقية عند Google؛ نقفلها قبل الطلب · '+n.split('/').pop().slice(0,18));try{await rawAPI('stop',{runtime:n},signal,0);closedAt=Date.now();observedRuntimes=observedRuntimes.filter(x=>x!==n);}catch(e){if(signal.aborted)throw e;}}
    const outside=(account?.activeTotal||0)-(account?.runtimes||[]).length;if(outside>0)logAllocation('عندك '+outside+' جلسة Colab مفتوحة خارج مدار؛ ممكن تمنع Google من إعطائك جلسة جديدة');}
   let releaseWaits=0;
   for(let attempt=0;;attempt++){
    const id=crypto.randomUUID(),requestId=crypto.randomUUID();job={runtime:'runtimes/madarweb-'+id,id,requestId,gpu:engine,highMemory:engine==='CPU'?false:wantsHighMemory(),kind:toolKey,fallbackOK:cpuOK&&engine!=='CPU'&&!!account?.cpu};remember(job);logAllocation('طلب '+engine+(job.highMemory?' · ذاكرة عالية':' · ذاكرة قياسية'));
    try{const op=await api('create',{id,requestId,gpu:engine,highMemory:job.highMemory},signal);if(op.failed){const e=Error('رفضت Google تخصيص '+engine+' · '+(op.failureCode||'RESOURCE_UNAVAILABLE'));e.allocationRejected=true;throw e;}if(!op.done)job.operation=op.name;else job.allocated=true;remember(job);await waitRuntime(signal);delete job.fallbackOK;logAllocation('تم تخصيص '+engine);break;}
    catch(e){logAllocation(e.message);if(e.allocationRejected&&closedAt&&Date.now()-closedAt<90000&&releaseWaits<5&&!signal.aborted){releaseWaits++;try{await rawAPI('stop',{runtime:job.runtime},signal,0);}catch{}job=null;remember(null);message('Google تقفل جلستك السابقة؛ نعيد الطلب بعد ثواني ('+releaseWaits+'/5)…');await pause(8000,signal);attempt--;continue;}if((e.allocationRejected||e.gpuSlow)&&job?.fallbackOK&&!signal.aborted){try{await rawAPI('stop',{runtime:job.runtime},signal,0);}catch{}job=null;remember(null);engine='CPU';cpuNotice();message('نحوّل على المعالج…');continue;}if(e.gpuSlow)throw e;if(!e.allocationRejected||attempt>0)throw e;const chosen=await chooseReplacement(signal);if(!chosen)throw e;await rawAPI('stop',{runtime:chosen.runtime},signal);sessions.clearRuntime(chosen.runtime);observedRuntimes=observedRuntimes.filter(n=>n!==chosen.runtime);await rawAPI('stop',{runtime:job.runtime},signal);job=null;remember(null);message('أُغلقت الجلسة المختارة؛ إعادة طلب '+engine+' مرة واحدة…');}
   }
  }
  job.jobId=crypto.randomUUID();job.state='preparing';job.hasLocalResult=false;job.lastUsed=Date.now();job.kind=taskSpec?.task|| (downloadMode?'download':'separate');delete job.config;remember(job);partialParts.clear();resultKey='';transferKey='';
  for(let attempt=0;;attempt++){try{const prepared=await api('prepare',{runtime:job.runtime,...(job.takeover?{takeover:true}:{})},signal,0);delete job.takeover;job.kernel=prepared.kernel;if(prepared.gpu)job.gpu=prepared.gpu;remember(job);if(WARM.includes(toolKey))rawAPI('warm',{runtime:job.runtime,jobId:job.jobId,tool:toolKey,kernel:prepared.kernel},AbortSignal.timeout(20000),0).catch(()=>{});break;}catch(e){/* A card Google has just given may need a few minutes to boot. Releasing it and asking again
   is what made Google refuse (a free account cannot get a new card right after giving one back), so
   the page keeps knocking on the same machine instead. */if(attempt>=7||!(/404|تهيأ|HTTP 50/.test(e.message)||e instanceof TypeError||[502,503,504].includes(e.status)))throw e;logAllocation('تجهيز الجلسة ما اكتمل ('+(e.code||e.status||e.name)+')؛ نعيد ('+(attempt+1)+'/8)');message('الجلسة الجديدة تتجهز عند Google؛ لحظات…');await pause(attempt<2?3000:8000,signal);}}
 }
 async function startExtraTask(signal){
  const config={task:taskSpec.task};for(const f of taskSpec.fields){const input=q('#cloud-'+f.id);if(f.type==='file'){const selected=input.files[0];if(!selected&&!initialSubtitles||selected?.size>2*1048576)throw Error('اختر ملف SRT حتى 2 MB');config[f.id]=selected?await selected.text():initialSubtitles;}else config[f.id]=input.value;}if(captionEditor&&(!q('#cloud-operation')||/Burn$/.test(config.operation)))Object.assign(config,captionEditor.config());
  if(!taskSpec.noFile){if(!file||!file.size||file.size>taskSpec.max*1048576)throw Error('اختر ملفًا حتى '+taskSpec.max+' MB');const ext=file.name.split('.').pop().toLowerCase();if(!taskSpec.exts.includes(ext))throw Error('صيغة الملف غير مناسبة لهذه الأداة');Object.assign(config,{sourceName:sourceName(file.name),ext,size:file.size,chunks:Math.ceil(file.size/PART),sha256:'0'.repeat(64)});}
  if(config.task==='imagegen'&&!config.name)config.name=requestedName(config.prompt);validateCloudConfig(config);const info=await check(signal);const engine=q('#colabGPU').value;if(!job&&(!eligibleGPU(engine,info)))throw Error('اختيار البطاقة أو ملف ذاكرة الجلسة غير مؤهل حاليًا؛ راجع رسالة الموارد أعلاه');
  // A saved session can end on Google's side (idle, recycled) while the page still holds it.
  // Then its files answer 404: instead of stopping with an error, open a fresh session once.
  let reused=!!job?.runtime;startRail(taskSpec.noFile?['تجهيز الجلسة','تجهيز الأداة','المعالجة','التنزيل']:['تجهيز الجلسة','الرفع','تجهيز الأداة','المعالجة','التنزيل']);const early=taskSpec.noFile?null:earlyDrive(file,signal);
  for(let round=0;;round++){
   try{
    await acquireSession(engine,signal);
    if(!taskSpec.noFile){step('الرفع');const sent=await sendFile(file,signal,round===0?early:null);config.sha256=sent.sha256;if(sent.driveInput)config.driveInput=sent.driveInput;else delete config.driveInput;}
    break;
   }catch(e){if(round>0||signal.aborted||!(reused||job?.adopted)||/عملية شغالة|عملية تعمل|غير مؤهل/.test(e.message))throw e;message('الجلسة السابقة ما زبطت؛ قفلناها ونفتح جلسة جديدة تلقائيًا…');await forgetSession(signal);reused=false;}
  }
  job.config=config;remember(job);message('تشغيل '+taskSpec.title+'…');
  // A platform that refuses one Colab machine's address often accepts another: one automatic try on a fresh machine.
  for(let fresh=0;;fresh++){try{await runJob({runtime:job.runtime,kernel:job.kernel,...config},signal);await monitor(signal);return;}catch(e){if(!downloadMode||fresh>0||signal.aborted||e.code!=='PLATFORM_VERIFICATION')throw e;for(const id of ['#colabPlatformHelp','#colabDiagnostic','#colabRetry'])q(id)?.remove();logAllocation('المنصة رفضت عنوان جهاز Colab هذا؛ نطلب جهازًا جديدًا بعنوان مختلف');message('المنصة رفضت جهاز Colab هذا؛ نجرب جهازًا ثانيًا تلقائيًا…');await forgetSession(signal);await acquireSession(engine,signal);job.config=config;remember(job);}}
 }
 q('#colabRun').onclick=()=>{let quick=false;try{const r=clipRange(q('#colabRange').value,q('#colabStart').value,q('#colabDuration').value);quick=!!fastPlan(file,r.start,r.duration);}catch{}task(async signal=>{
  if(!q('#colabConsent').checked)throw Error('فعّل الموافقة على رفع الملف واستخدام رصيد Colab أولًا');message('جاري التجهيز…');if(toolKey==='separate'&&!downloadMode&&!taskSpec&&selectedFiles.length>1){await runBatch(signal);return;}if(toolKey==='separate'&&file)await readable(file);if(taskSpec){if(taskSpec.noFile||!selectedFiles.length){await startExtraTask(signal);return;}if(selectedFiles.length>5||selectedFiles.reduce((n,f)=>n+f.size,0)>512*1048576)throw Error('اختر حتى 5 ملفات بإجمالي 512 MB');if(completedFiles.size===selectedFiles.length){completedFiles.clear();batchBytes=0;}const picked=[...selectedFiles];if(picked.some(f=>!taskSpec.exts.includes(f.name.split('.').pop().toLowerCase())))throw Error('توجد صيغة غير مناسبة في المجموعة');if(/Burn$/.test(q('#cloud-operation')?.value||'')&&picked.some(f=>f.type.startsWith('audio/')||!['mp4','mkv','mov','webm','avi','mpeg'].includes(f.name.split('.').pop().toLowerCase())))throw Error('اختر فيديوهات فقط عند الكتابة على الفيديو');for(let i=0;i<picked.length;i++){if(completedFiles.has(i))continue;if(signal.aborted)throw new DOMException('Cancelled','AbortError');if(batchBytes>256*1048576)throw Error('احفظ النتائج وابدأ دفعة جديدة لتخفيف ذاكرة المتصفح');file=picked[i];captionEditor?.sync();captionEditor?.load(file);queueStatus.textContent='الملف '+(i+1)+' من '+picked.length+' · '+file.name;await startExtraTask(signal);completedFiles.add(i);}queueStatus.textContent='اكتملت '+completedFiles.size+' من '+picked.length+' ملفات.';return;}if(downloadMode){const url=downloadURL(q('#colabLink').value),info=await check(signal);let engine=q('#colabGPU').value;if(engine==='CPU'&&!info.cpu)engine=(info.specs[0]?.accelerator)||'T4';if(!job&&(!eligibleGPU(engine,info)))throw Error('المورد المختار غير مؤهل للحساب حاليًا');startRail(['تجهيز الجلسة','تجهيز الأداة','المعالجة','التنزيل']);await acquireSession(engine,signal);job.config={task:'download',url};remember(job);await runJob({runtime:job.runtime,kernel:job.kernel,...job.config},signal);await monitor(signal);return;}if(!file||!file.size||file.size>512*1048576)throw Error('اختر صوتًا أو فيديو غير فارغ حتى 512 MB');const ext=file.name.split('.').pop().toLowerCase();if(!MEDIA_INPUTS.includes(ext))throw Error('صيغة الملف غير مدعومة');const {start,duration}=clipRange(q('#colabRange').value,q('#colabStart').value,q('#colabDuration').value);
  // Quick engine first (behind the Colab connection); whatever it cannot finish goes on to Colab below.
  let preAudio;{let plan=fastPlan(file,start,duration);if(plan){plan.model=chosenModel();logAllocation('نموذج الفصل: '+(plan.model==='precise'?'الدقيق · RoFormer':'السريع · MDX'));
   // Clips longer than 25 minutes go straight to Colab; the quick engine keeps the short ones.
   const media=await mediaSeconds(file);
   if(media>MODAL_MAX_SECONDS){deviceWhy='المدة '+Math.round(media)+' ث (أطول من 25 دقيقة): Colab مباشرة';logAllocation('المقطع أطول من 25 دقيقة · Colab مباشرة');plan=null;}
   else if(plan.model==='precise')deviceWhy='النموذج الدقيق: على السيرفر مباشرة';
   else{const d=await deviceFirst(plan,signal,media);if(d.done)return;if(d.audio)preAudio=d.audio;if(d.colab){logAllocation('جهازك يفصل حتى 10 دقائق؛ المقطع أطول · Colab مباشرة');plan=null;}}}if(plan){const whole=isVideoName(file.name)&&(!preAudio||file.size>150*1048576);startRail(whole?['الرفع','المعالجة','التنزيل']:[...(plan.extract&&!preAudio?['تجهيز الصوت في جهازك']:[]),'الرفع','المعالجة','التنزيل',...(plan.mux?['تركيب الفيديو في جهازك']:[])],plan.model==='precise'?'separate-precise':'separate-fast');try{if(whole){const info=await serverWhole(file,plan,signal);if(info){route('انفصل في Modal'+(plan.model==='precise'?' · الدقيق':''),info);return;}throw Error('fast off');}let payload=file;if(plan.extract){if(preAudio){payload=preAudio;}else{message('نطلع الصوت من الفيديو في جهازك…');payload=preAudio=await extractAudio(file,p=>message('نطلع الصوت من الفيديو · '+p+'٪'));}}
   if(payload){let blob=await fastSeparate(payload,plan.out,signal,plan.model);if(blob){const info=await fastDeliver(blob,plan);route('انفصل في Modal'+(plan.model==='precise'?' · الدقيق':''),'sent '+sizeMB(payload.size)+(plan.extract?' (صوت مستخرج)':'')+(info?' · '+info:''));return;}}}
   catch(e){if(signal.aborted)throw e;if(unreadable(e))throw unreadableError();logAllocation('المسار السريع: '+String(e.message||e).slice(0,120));message('جاري التجهيز…');}
   stopRail();report('fast',{tool:toolKey,message:'تحوّل من المعالج السريع إلى Colab',log:[...allocationLog.children].slice(-12).map(li=>li.textContent).join('\n')});try{await freshGrant(8);}catch{}}}
  if(toolKey==='separate'){await releaseSeparator();clearRunning();}
  if(toolKey==='separate')route('رايح إلى Colab',fastPlan(file,start,duration)?'بعد Modal':'مباشرة · '+(start||duration?'مقطع مقصوص':grant?'صيغة/حجم':'بدون ربط'));
  const info=await check(signal);if(!job&&!info.specs.length)throw Error('Google ما عطتنا كرت شاشة فاضي الحين، وإزالة الموسيقى تحتاجه. جرّب بعد دقائق · GPU_UNAVAILABLE');
  // Video + music removal: only the audio travels (seconds instead of minutes); the cleaned
  // audio is put back on the original picture on this device. Not for a trimmed range or
  // containers that cannot hold the AAC result without re-encoding.
  const wantMode=q('#colabMode').value,wantFormat=q('#colabOutputFormat').value;let source=file,mux=null,mode=wantMode,outputFormat=wantFormat;
  const audioOnly=isVideoName(file.name)&&!start&&!duration&&(wantMode==='audio'||['mp4','mkv','mov'].includes(wantFormat));const inCloud=audioOnly&&driveReady.has(readyKey(file))&&driveGranted&&grant;
  startRail([...(audioOnly&&!inCloud?['تجهيز الصوت في جهازك']:[]),'تجهيز الجلسة','الرفع','تجهيز الأداة','المعالجة','التنزيل',...(audioOnly&&wantMode==='video'?['تركيب الفيديو في جهازك']:[])]);
  if(inCloud){if(wantMode==='video'){mux={video:file,ext:wantFormat};mode='audio';outputFormat='m4a';}}else if(audioOnly){message('نطلع الصوت من الفيديو في جهازك…');const x0=performance.now();try{const audio=preAudio||await extractAudio(file,p=>message('نطلع الصوت من الفيديو · '+p+'٪'));if(audio){source=audio;if(wantMode==='video'){mux={video:file,ext:wantFormat};mode='audio';outputFormat='m4a';}message('الصوت جاهز ('+(audio.size/1048576).toFixed(1)+' MB بدل '+(file.size/1048576).toFixed(1)+' MB)');logAllocation('استخراج الصوت في الجهاز · '+secs(performance.now()-x0)+' · '+sizeMB(file.size)+' ← '+sizeMB(audio.size));}else logAllocation('استخراج الصوت: الفيديو بدون صوت · نرفع الملف كامل');}catch(e){if(signal.aborted)throw e;logAllocation('استخراج الصوت فشل بعد '+secs(performance.now()-x0)+' · '+String(e.message||e).slice(0,90)+' · نرفع الفيديو كامل');}}
  const early=earlyDrive(source,signal);let sent,reused=!!job?.runtime;
  for(let round=0;;round++){try{step('تجهيز الجلسة');await acquireSession(q('#colabGPU').value,signal);step('الرفع');sent=await sendFile(source,signal,round===0?early:null);break;}
   catch(e){if(round>0||signal.aborted||!(reused||job?.adopted)||/عملية شغالة|عملية تعمل/.test(e.message))throw e;message('الجلسة السابقة ما زبطت؛ قفلناها ونفتح جلسة جديدة تلقائيًا…');await forgetSession(signal);reused=false;}}
  const sext=source.name.split('.').pop().toLowerCase();pendingMux=mux;
  job.config={...(chosenModel()==='precise'?{model:'precise'}:{}),sourceName:sourceName(file.name),ext:sext,size:source.size,chunks:sent.chunks,sha256:sent.sha256,start,duration,mode,outputFormat,...(sent.driveInput?{driveInput:sent.driveInput}:{})};remember(job);step('تجهيز الأداة');message('اكتمل الرفع؛ نشغّل محرك الفصل…');await runJob({runtime:job.runtime,kernel:job.kernel,...job.config},signal);await monitor(signal);
 },{lazyGrant:quick});};
 q('#colabResume').onclick=()=>task(async signal=>{await check(signal);if(job?.jobId&&!job.config){try{job.config=await api('config',{runtime:job.runtime},signal);for(const f of taskSpec?.fields||[]){if(editedFields.has(f.id))continue;const input=q('#cloud-'+f.id),value=job.config[f.id];if(f.type==='file'){if(value)initialSubtitles=value;}else if(input&&typeof value==='string'&&(f.type!=='select'||f.options.some(o=>o[0]===value)))input.value=value;}if(downloadMode&&job.config.url&&!q('#colabLink').value)q('#colabLink').value=job.config.url;if(captionEditor){await captionEditor.restore(job.config);captionEditor.sync();}if(job.config.size)q('#colabFilename').textContent='المصدر المرفوع محفوظ في هذه الجلسة · '+(job.config.size/1048576).toFixed(1)+' MB';}catch(e){if(e.status!==404)throw e;}}await monitor(signal);});
 q('#colabGPU').addEventListener('change',()=>{refreshMemory();logAllocation('اختيار يدوي: '+q('#colabGPU').value);});
 // Every "end session" button shows what is happening on the button itself, wherever it is.
 const stopButtons=()=>content.querySelectorAll('#colabStop,[data-stop]');
 const stopState=(text,busy)=>{for(const b of stopButtons()){b.dataset.label??=b.textContent;b.textContent=text??b.dataset.label;b.disabled=!!busy;b.classList.toggle('stop-done',text!=null&&!busy);}};
 q('#colabDriveClear').onclick=async()=>{const btn=q('#colabDriveClear'),span=q('#colabDriveUsage span');if(busy){span.textContent='انتظر لين تخلص العملية الحالية، بعدين امسح.';return;}if(!clearArmed){clearArmed=true;btn.textContent='متأكد؟ اضغط مرة ثانية';return;}btn.disabled=true;btn.textContent='جارٍ المسح…';try{const n=await driveCacheClear(grant);span.textContent='✓ انمسحت ملفات التسريع ('+n+'). أول استخدام جاي ياخذ وقت التجهيز من جديد.';btn.hidden=true;}catch{span.textContent='ما قدرنا نمسح الحين؛ جرّب بعدين.';}btn.disabled=false;btn.textContent='امسح';clearArmed=false;};showDriveUsage();
 q('#colabStop').onclick=async()=>{if(stopping)return;if(!job){if(busy){batchCancel=true;control?.abort();stopState('✓ ألغينا العملية',false);setTimeout(()=>{stopState(null,false);syncStop();},2500);}else syncStop();return;}control?.abort();stopping=true;stopState('جارٍ إنهاء الجلسة…',true);try{if(job.allocated)await waitRuntime(new AbortController().signal,true);await api('stop',{runtime:job.runtime});job=null;remember(null);partialParts.clear();transferKey='';message('انتهت الجلسة وانحذفت ملفاتها.');stopState('✓ انتهت الجلسة وانحذفت ملفاتها',false);setTimeout(()=>stopState(null,false),5000);}catch(e){stopState('تعذر الإنهاء — اضغط مرة ثانية',false);setTimeout(()=>stopState(null,false),5000);fail(e);}finally{stopping=false;}};
 const advanced=document.createElement('details');advanced.className='cloud-settings';advanced.innerHTML='<summary>خيارات إضافية</summary><div class="fields-row"></div>';const resource=q('#colabGPU').closest('label'),originalRow=resource.parentElement;advanced.querySelector('.fields-row').append(resource);const memory=q('#colabMemory')?.closest('label');if(memory)advanced.append(memory);q('#colabConsent').parentNode.before(advanced);if(!taskSpec&&!downloadMode)advanced.querySelector('summary').after(q('#colabRange').closest('label'),q('#colabTimeFields'),q('#colabTimeHint'));if(modelPick.isConnected){originalRow.classList.add('output-model');originalRow.append(modelPick);originalRow.after(q('#colabModelNote'));}if([...originalRow.children].every(child=>child.hidden))originalRow.hidden=true;if(taskSpec||downloadMode)advanced.hidden=true;else advanced.querySelector('.fields-row').hidden=true;
 if(job)message('توجد جلسة محفوظة. اتصل بـGoogle؛ استرجع آخر عملية لهذه الأداة أو ابدأ عملية جديدة بعد اكتمالها.');
 const filePicker=!taskSpec?.noFile&&!downloadMode?mountFilePicker(q('#colabFile'),{accept:taskSpec?.accept||'audio/*,video/*'}):null;
 // Sensible output for the file that was just picked: a video gives a video, a sound gives a sound.
 q('#colabFile').addEventListener('madar:picked',e=>{const kind=e.detail.kind;
  if(!taskSpec&&!downloadMode){const mode=q('#colabMode'),video=mode.querySelector('option[value="video"]');video.disabled=kind!=='video';mode.value=kind==='video'?'video':'audio';formatOptions();}
  const format=q('#cloud-format');if(format&&taskSpec?.task==='convert'){for(const o of format.options)o.disabled=kind==='audio'&&VIDEO_OUTPUTS.some(([v])=>v===o.value);format.value=kind==='audio'?'mp3':'mp4';format.dispatchEvent(new Event('change'));}
 });
 {const format=q('#cloud-format'),quality=q('#cloud-quality');if(format&&quality&&taskSpec?.task==='convert'){const sync=()=>quality.closest('label').hidden=AUDIO_OUTPUTS.some(([v])=>v===format.value);format.addEventListener('change',sync);sync();}}
 {const resume=q('#colabResume');const syncResume=()=>{resume.hidden=!job;};syncResume();const keep=remember;remember=j=>{keep(j);syncResume();};}
 const steps=wizard?setupWizard(content,{embedded:wizard==='embedded',connected:()=>!!grant&&Date.now()<expires,hasInput:()=>downloadMode?!!q('#colabLink')?.value.trim():taskSpec?.noFile||!!(file||selectedFiles?.length),onEvent}):null;if(steps)onEvent=((prev)=>(type,data)=>{prev?.(type,data);steps.event(type);})(onEvent);
 return{steps,run(){q('#colabConsent').checked=true;q('#colabRun').click();},pick(){filePicker?.open();},load(files,opts={}){if(opts.model&&modelPick.isConnected)setModel(opts.model,false);if(files?.[0]&&!downloadMode){selectedFiles=[...files];completedFiles.clear();batchBytes=0;file=files[0];captionEditor?.load(file);captionEditor?.sync();resizePreview?.load(file);try{const transfer=new DataTransfer();for(const f of files)transfer.items.add(f);q('#colabFile').files=transfer.files;q('#colabFile').dispatchEvent(new Event('change'));}catch{}if(opts.format&&q('#cloud-format')&&[...q('#cloud-format').options].some(o=>o.value===opts.format&&!o.disabled)){q('#cloud-format').value=opts.format;q('#cloud-format').dispatchEvent(new Event('change'));}for(const [key,value] of Object.entries(opts.fields||{})){const input=q('#cloud-'+key);if(input&&(input.tagName!=='SELECT'||[...input.options].some(o=>o.value===value&&!o.disabled))){input.value=value;input.dispatchEvent(new Event('change'));}}q('#colabFilename').textContent='الملف المحدد: '+file.name+' · '+(file.size/1048576).toFixed(1)+' MB';if(opts.mode&&q('#colabMode')&&[...q('#colabMode').options].some(o=>o.value===opts.mode&&!o.disabled)){q('#colabMode').value=opts.mode;q('#colabMode').dispatchEvent(new Event('change'));}if(opts.recipeNote)q('#colabProgress').textContent=opts.recipeNote;}
  if(downloadMode&&opts.link&&q('#colabLink')){q('#colabLink').value=opts.link;q('#colabLink').dispatchEvent(new Event('input'));}
  setTimeout(()=>{try{showFast();}catch{}},0);
  if(opts.autoRun&&(file||downloadMode&&opts.link)){/* a recipe step or the assistant: start by itself once the Google connection is ready ('wait' = as long as it takes) */const began=Date.now();let started=false;const go=()=>{if(disposed||started)return;if(busy){setTimeout(go,400);return;}if(connectionReady&&grant){started=true;q('#colabConsent').checked=true;q('#colabRun').click();return;}if(opts.autoRun==='wait'||Date.now()-began<20000){setTimeout(go,400);return;}q('#colabProgress').textContent='اضغط زر البدء عشان نكمل الخطوة.';};setTimeout(go,400);}},
 needsGoogle(){return !grant;},isBusy(){return busy;},canConnect(){return connectionReady&&!busy;},connect(){if(connectionReady)q('#colabConnect').click();},cancel(){q('#colabStop')?.click();},dispose(){if(rail){clearInterval(rail.timer);rail=null;}disposed=true;if(job?.runtime&&!job.allocated&&busy){const pending=job.runtime;job=null;remember(null);sessions.clearRuntime(pending);rawAPI('stop',{runtime:pending},undefined,0).catch(()=>{});}filePicker?.dispose();captionEditor?.dispose();resizePreview?.dispose();previewCleanup?.();control?.abort();partialParts.clear();if(inlineURL)URL.revokeObjectURL(inlineURL);}};
}

// One step at a time: connect → file → processing → result. Existing elements are only
// grouped and shown/hidden; every original control and handler keeps working.
const WIZARD=[['connect','الاتصال'],['file','الملف'],['run','المعالجة'],['result','النتيجة']];
function setupWizard(content,{embedded,connected,hasInput,onEvent}){
 const q=s=>content.querySelector(s),kids=[...content.children];
 content.classList.add('colab-wizard');
 const runRow=q('#colabRun').parentElement,account=q('#colabAccount');
 const tag=(el,step)=>{if(el)el.dataset.ws=step;};
 for(const el of kids){const i=kids.indexOf(el);tag(el,i<=kids.indexOf(account)?'connect':i<kids.indexOf(runRow)?'file':'run');}
 tag(runRow,'file');tag(q('#colabPrivacy'),'connect');tag(q('#colabDriveUsage'),'connect');tag(q('#colabResult'),'result');
 const keep=account.nextElementSibling;if(keep?.classList.contains('micro'))tag(keep,'run');
 // Session controls move next to the progress they belong to.
 const stopRow=document.createElement('div');stopRow.className='actions';stopRow.dataset.ws='run';stopRow.append(q('#colabStop'));q('#colabError').after(stopRow);
 const resume=q('#colabResume');resume.textContent='متابعة آخر عملية';
 const hint=document.createElement('p');hint.className='inline-error';hint.dataset.ws='file';runRow.before(hint);
 // Result step extras.
 const again=document.createElement('div');again.className='actions';again.dataset.ws='result';
 const another=document.createElement('button');another.className='button secondary full';another.textContent='معالجة ملف آخر';another.onclick=()=>go('file');
 const end=document.createElement('button');end.className='button secondary full';end.textContent='إنهاء جلسة Colab وحذف ملفاتها';end.dataset.stop='1';end.onclick=()=>q('#colabStop').click();
 again.append(another,end);q('#colabResult').after(again);
 const bar=document.createElement('ol');bar.className='wizard-steps';const back=document.createElement('button');back.type='button';back.className='wizard-back';back.textContent='→ رجوع';
 if(!embedded)content.prepend(bar,back);
 let current,visited=new Set();
 function go(step,{scroll=true}={}){current=step;visited.add(step);content.dataset.step=step;
  for(const el of content.children)if(el.dataset.ws)el.classList.toggle('ws-off',el.dataset.ws!==step);
  bar.replaceChildren(...WIZARD.map(([id,label],i)=>{const li=document.createElement('li');li.textContent=(i+1)+'. '+label;li.className=id===step?'active':visited.has(id)?'done':'';if(visited.has(id)&&id!==step){li.tabIndex=0;li.setAttribute('role','button');li.onclick=()=>go(id);}return li;}));
  back.hidden=step==='connect';
  if(scroll)(content.closest('dialog')||content).scrollTo?.({top:0,behavior:'smooth'});
 }
 back.onclick=()=>go(current==='result'?'run':current==='run'?'file':'connect');
 // New messages (errors, review notes, retry) appear in the step that is open.
 new MutationObserver(list=>{for(const m of list)for(const n of m.addedNodes)if(n.nodeType===1&&n.parentElement===content&&!n.dataset.ws&&n!==bar&&n!==back){n.dataset.ws=current;}}).observe(content,{childList:true});
 new MutationObserver(()=>{if(q('#colabResult').children.length&&current!=='result')go('result');}).observe(q('#colabResult'),{childList:true});
 q('#colabRun').addEventListener('click',e=>{hint.textContent='';q('#colabConsent').checked=true;if(!grant){e.stopImmediatePropagation();go('connect');q('#colabAccount').textContent='اتصل بـ Google أولًا، بعدها نكمل.';return;}const missing=!hasInput()?'اختر الملف أولًا':!q('#colabConsent').checked?'فعّل الموافقة تحت':'';if(missing){hint.textContent=missing;e.stopImmediatePropagation();return;}go('run');},true);
 resume.addEventListener('click',()=>go('run'));
 go(connected()?'file':'connect',{scroll:false});
 return{go,get current(){return current;},event(type){if(type==='connected'&&current==='connect')go('file');}};
}
