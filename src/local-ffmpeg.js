// FFmpeg (WebAssembly) on the visitor's device: used to send only the audio of a video to
// Colab and to put the cleaned audio back on the original picture afterwards.
const ENGINE={classWorkerURL:'/ffmpeg-worker.js',coreURL:'/runtime/ffmpeg-core.js?v=0.12.10',wasmURL:'/runtime/ffmpeg-core.wasm?v=0.12.10'};
const abs=u=>new URL(u,location.origin).href;
export async function engine(report){const {FFmpeg}=await import('@ffmpeg/ffmpeg');const ff=new FFmpeg();if(report)ff.on('progress',e=>report(Math.min(99,Math.max(0,Math.round(e.progress*100)))));await ff.load({classWorkerURL:abs(ENGINE.classWorkerURL),coreURL:abs(ENGINE.coreURL),wasmURL:abs(ENGINE.wasmURL)});return ff;}
const VIDEO=['mp4','mkv','mov','webm','avi','mpeg','m4v','ts'];
export const isVideoName=name=>VIDEO.includes(String(name).split('.').pop().toLowerCase());
// Inputs are read straight from the visitor's files (WORKERFS) instead of being copied into the
// engine's memory: a long video no longer takes three times its size in memory, which is what made
// phones close the page while the cleaned audio was put back on the video. Falls back to copying
// on engines without WORKERFS.
async function inputs(ff,list){try{await ff.createDir('/in');await ff.mount('WORKERFS',{blobs:list.map(([name,data])=>({name,data}))},'/in');return list.map(([name])=>'/in/'+name);}catch{for(const [name,data] of list)await ff.writeFile(name,new Uint8Array(await data.arrayBuffer()));return list.map(([name])=>name);}}
// The audio track as it is (no re-encoding, so it takes seconds even for a long episode),
// in Matroska which accepts any audio codec. Returns null if the video has no audio.
export async function extractAudio(file,report=()=>{}){const ff=await engine(report);try{const [src]=await inputs(ff,[['in.bin',file]]);const code=await ff.exec(['-i',src,'-map','0:a:0','-vn','-sn','-dn','-c:a','copy','-map_metadata','-1','audio.mkv']);if(code!==0)return null;const bytes=await ff.readFile('audio.mkv');return bytes.length?new File([bytes],file.name.replace(/\.[^.]+$/,'')+'-audio.mkv',{type:'audio/x-matroska'}):null;}finally{ff.terminate();}}
// The cleaned audio on the original picture (stream copy, no re-encoding).
export async function muxAudio(video,audio,ext,report=()=>{}){const ff=await engine(report);try{const [v,a]=await inputs(ff,[['video.bin',video],['audio.bin',audio]]);const code=await ff.exec(['-i',v,'-i',a,'-map','0:v:0','-map','1:a:0','-c','copy','-shortest','-map_metadata','-1',...(ext==='mp4'||ext==='mov'?['-movflags','+faststart']:[]),'out.'+ext]);if(code!==0)throw Error('ما قدرنا نركّب الصوت النظيف على الفيديو في جهازك');return new Blob([await ff.readFile('out.'+ext)],{type:ext==='mp4'?'video/mp4':ext==='mov'?'video/quicktime':'video/x-matroska'});}finally{ff.terminate();}}
// Any audio or video → 44.1 kHz stereo samples, for separation on this device.
export async function decodePCM(file,report=()=>{}){const ff=await engine(report);try{const [src]=await inputs(ff,[['in.bin',file]]);const code=await ff.exec(['-i',src,'-map','0:a:0','-vn','-sn','-dn','-ac','2','-ar','44100','-f','s16le','pcm.raw']);if(code!==0)throw Error('ما قدرنا نقرأ صوت الملف في جهازك');const raw=await ff.readFile('pcm.raw');const n=raw.length>>2,view=new Int16Array(raw.buffer,raw.byteOffset,n*2),left=new Float32Array(n),right=new Float32Array(n);for(let i=0;i<n;i++){left[i]=view[2*i]/32768;right[i]=view[2*i+1]/32768;}return{left,right,seconds:n/44100};}finally{ff.terminate();}}
const ENCODE={mp3:['-c:a','libmp3lame','-b:a','192k'],m4a:['-c:a','aac','-b:a','160k'],aac:['-c:a','aac','-b:a','160k','-f','adts'],wav:['-c:a','pcm_s16le'],flac:['-c:a','flac'],ogg:['-c:a','libvorbis','-q:a','5'],opus:['-c:a','libopus','-b:a','128k']};
const AUDIO_MIME={mp3:'audio/mpeg',m4a:'audio/mp4',aac:'audio/aac',wav:'audio/wav',flac:'audio/flac',ogg:'audio/ogg',opus:'audio/ogg'};
// Separated samples → a file in the format the visitor chose.
export async function encodePCM(left,right,fmt,report=()=>{}){if(!ENCODE[fmt])throw Error('صيغة غير مدعومة: '+fmt);const n=left.length,pcm=new Int16Array(n*2);for(let i=0;i<n;i++){pcm[2*i]=Math.max(-32768,Math.min(32767,Math.round(left[i]*32767)));pcm[2*i+1]=Math.max(-32768,Math.min(32767,Math.round(right[i]*32767)));}const ff=await engine(report);try{await ff.writeFile('pcm.raw',new Uint8Array(pcm.buffer));const code=await ff.exec(['-f','s16le','-ar','44100','-ac','2','-i','pcm.raw',...ENCODE[fmt],'out.'+fmt]);if(code!==0)throw Error('ما قدرنا نجهز ملف الصوت في جهازك');return new Blob([await ff.readFile('out.'+fmt)],{type:AUDIO_MIME[fmt]});}finally{ff.terminate();}}
