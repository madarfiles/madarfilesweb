"""Madar fast lane on Modal: music removal on a dedicated GPU, no Google account needed.

The site (Netlify) hands out one-use tickets with per-visitor and per-day limits; this app
redeems each ticket with the site before doing any GPU work, so nobody can spend the
account's credit by calling it directly.

Whole videos are sent in pieces (16 MB each, so a slow phone connection never runs into the
150-second request limit), joined on the server, and the clean voice is put back on the video
here, so the phone does no heavy work. Pieces and results wait in a temporary volume: the pieces
are deleted as soon as they are joined, results after the phone downloads them or 12 hours at most.
Deployed by .github/workflows/modal.yml with the account token kept in GitHub Secrets.
"""
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import modal

SITE = 'https://madarfiles.netlify.app'  # server-to-server ticket checks (works under any domain)
ORIGINS = ['https://madarfiles.com', 'https://www.madarfiles.com', 'https://madarfiles.netlify.app']
MODEL = 'UVR-MDX-NET-Voc_FT.onnx'  # same model as the Colab tool, so results match
# The visitor's optional precise model: Mel-Band RoFormer Kim FT2 "bleedless" (unwa), trained to
# leave as little music as possible in the voice. On a real clip with a ney (49 s, L4) it left far
# less music than the previous BS-RoFormer (viperx) and the fast model, and took 6.1 s against
# 11.6 s for viperx and 4.8 s for the fast model.
STRONG = 'mel_band_roformer_kim_ft2_bleedless_unwa.ckpt'
STRONG_MAX_SECONDS = 25 * 60  # longer clips go to Colab (the site sends them there directly)
MDXC_PARAMS = {'segment_size': 256, 'override_model_segment_size': False, 'batch_size': 1, 'overlap': 2, 'pitch_shift': 0}
STRONG_EXTRA = {'use_autocast': True}
MODELS = '/models'
MAX_BYTES = 150 * 1024 * 1024
FILE_MAX_BYTES = 1024 * 1024 * 1024  # a whole video sent in pieces
CHUNK_BYTES = 16 * 1024 * 1024
VIDEO_OUTS = {'mp4': 'video/mp4', 'mov': 'video/quicktime', 'mkv': 'video/x-matroska'}
TEMP = '/temp'
MAX_SECONDS = 25 * 60  # longer clips go to Colab (the site sends them there directly)
IN_EXTS = {'mkv', 'mka', 'mp4', 'm4a', 'mov', 'webm', 'mp3', 'aac', 'wav', 'flac', 'ogg', 'opus', 'm4b', 'aiff', 'aif', 'wma', 'amr', 'ac3', 'eac3', 'mp2', 'alac'}
OUT = {
    'm4a': (['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4'], 'audio/mp4'),
    'mp3': (['-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3'], 'audio/mpeg'),
    'wav': (['-c:a', 'pcm_s16le', '-f', 'wav'], 'audio/wav'),
    'flac': (['-c:a', 'flac', '-f', 'flac'], 'audio/flac'),
    'ogg': (['-c:a', 'libvorbis', '-q:a', '5', '-f', 'ogg'], 'audio/ogg'),
    'opus': (['-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg'], 'audio/ogg'),
    'aac': (['-c:a', 'aac', '-b:a', '192k', '-f', 'adts'], 'audio/aac'),
}

app = modal.App('madar-fast')
# Which calls have actually started on a GPU (a call waiting for a free card is 'queued').
started = modal.Dict.from_name('madar-fast-started', create_if_missing=True)
# Pieces of uploads and finished files waiting to be downloaded (v2: many writers at once).
temp = modal.Volume.from_name('madar-fast-temp', create_if_missing=True, version=2)


def _fetch_model():
    """Bakes both model files into the image so a cold container never downloads them."""
    from audio_separator.separator import Separator
    for name in (MODEL, STRONG):
        try:
            Separator(model_file_dir=MODELS, output_dir='/tmp').load_model(model_filename=name)
        except Exception as error:  # no GPU while building; only the downloaded file matters
            print('model load on the build machine:', name, error)
        if not any(Path(MODELS).glob(name)):
            raise RuntimeError('model file was not downloaded: ' + name)


gpu_image = (
    modal.Image.debian_slim(python_version='3.11')
    .apt_install('ffmpeg')
    .pip_install('audio-separator[gpu]==0.48.0', 'onnxruntime-gpu[cuda,cudnn]==1.23.2', 'numpy==2.2.6', 'numba==0.61.2', 'nvidia-cublas-cu12>=12,<13')
    .run_function(_fetch_model)
)
web_image = modal.Image.debian_slim(python_version='3.11').pip_install('fastapi[standard]==0.115.12', 'httpx==0.28.1')


def _ffmpeg(*args):
    run = subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', *map(str, args)], capture_output=True, text=True, timeout=900)
    if run.returncode:
        raise RuntimeError('ffmpeg: ' + run.stderr.strip()[-300:])


def _seconds(path):
    run = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(path)], capture_output=True, text=True, timeout=60)
    try:
        return float(run.stdout.strip())
    except ValueError:
        return 0.0


def _mean_db(path):
    # Average loudness, so the report shows how much sound the separation took away: about 0 dB
    # removed means the model kept almost everything (little music in the clip, or music it took
    # for voice).
    run = subprocess.run(['ffmpeg', '-hide_banner', '-nostdin', '-i', str(path), '-af', 'volumedetect', '-f', 'null', '-'], capture_output=True, text=True, timeout=300)
    found = re.search(r'mean_volume:\s*(-?[\d.]+) dB', run.stderr)
    return float(found.group(1)) if found else None


def _mark_started():
    try:
        started.put(modal.current_function_call_id(), True)
    except Exception:
        pass


def _separate(separator, out_dir, data, ext, out, max_seconds):
    if ext not in IN_EXTS or out not in OUT:
        raise ValueError('BAD_FORMAT')
    _mark_started()
    work = Path(tempfile.mkdtemp(prefix='madar-'))
    try:
        source = work / ('in.' + ext)
        source.write_bytes(data)
        return _separate_path(separator, out_dir, source, work, out, max_seconds)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _separate_path(separator, out_dir, source, work, out, max_seconds, video=None):
    """Separates `source`; returns the clean audio, or with `video` the clean audio put back on
    the original picture (written to the temp volume, since a video is too big to return)."""
    seconds = _seconds(source)
    if seconds > max_seconds:
        raise ValueError('TOO_LONG')
    raw = work / 'in.wav'
    _ffmpeg('-i', source, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', raw)
    for old in out_dir.iterdir():
        old.unlink(missing_ok=True)
    names = separator.separate(str(raw), custom_output_names={'Vocals': 'voice'})
    if not names:
        raise RuntimeError('NO_OUTPUT')
    voice = Path(names[0])
    if not voice.is_absolute():
        voice = out_dir / voice
    args, _ = OUT[out]
    result = work / 'result.bin'
    in_db, out_db = _mean_db(raw), _mean_db(voice)
    meta = {'in_db': in_db, 'out_db': out_db}
    if video and _has_video(source):
        built = work / ('result.' + video)
        hevc = _video_codec(source) in ('hevc', 'h265')
        try:
            # The picture is copied as it is (no re-encoding); only the sound is new. HEVC gets the
            # tag Apple players need.
            _ffmpeg('-i', source, '-i', voice, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', *(['-tag:v', 'hvc1'] if hevc and video in ('mp4', 'mov') else []),
                    '-c:a', 'aac', '-b:a', '192k', '-shortest', '-map_metadata', '0', *(['-movflags', '+faststart'] if video in ('mp4', 'mov') else []), built)
        except RuntimeError as error:
            print('video rebuild failed, sending the clean audio:', error)
            built = None
        if built:
            final = Path(TEMP) / 'out' / (modal.current_function_call_id() + '.' + video)
            final.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(built, final)
            voice.unlink(missing_ok=True)
            temp.commit()
            return {**meta, 'file': final.name, 'size': final.stat().st_size, 'kind': 'video', 'ext': video}
    _ffmpeg('-i', voice, '-map_metadata', '-1', *args, result)
    voice.unlink(missing_ok=True)
    if video is not None:  # a file job asked for audio (or the input had no picture)
        final = Path(TEMP) / 'out' / (modal.current_function_call_id() + '.' + out)
        final.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(result, final)
        temp.commit()
        return {**meta, 'file': final.name, 'size': final.stat().st_size, 'kind': 'audio', 'ext': out}
    return {**meta, 'data': result.read_bytes()}


def _has_video(path):
    return bool(_video_codec(path))


def _video_codec(path):
    run = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,disposition', '-of', 'json', str(path)], capture_output=True, text=True, timeout=60)
    try:
        import json
        for stream in json.loads(run.stdout).get('streams', []):
            if not stream.get('disposition', {}).get('attached_pic'):
                return stream.get('codec_name', '')
    except Exception:
        pass
    return ''


def _separate_upload(separator, out_dir, upload, ext, out, video, max_seconds):
    """A whole file sent in pieces: join the pieces, then separate (and rebuild the video)."""
    if ext not in IN_EXTS or out not in OUT or (video and video not in VIDEO_OUTS):
        raise ValueError('BAD_FORMAT')
    _mark_started()
    temp.reload()
    parts = sorted((Path(TEMP) / 'up' / upload).glob('*.part'))
    if not parts:
        raise ValueError('NO_UPLOAD')
    work = Path(tempfile.mkdtemp(prefix='madar-'))
    try:
        source = work / ('in.' + ext)
        with open(source, 'wb') as joined:
            for part in parts:
                with open(part, 'rb') as piece:
                    shutil.copyfileobj(piece, joined, 4 * 1024 * 1024)
        shutil.rmtree(Path(TEMP) / 'up' / upload, ignore_errors=True)
        temp.commit()
        return _separate_path(separator, out_dir, source, work, out, max_seconds, video=video or '')
    finally:
        shutil.rmtree(work, ignore_errors=True)


# Cards in order of value for this work (L4, then the cheaper T4, then A10G); an idle card is let
# go after 15 s, since Modal bills the time a card waits for the next job too. Up to four cards
# at once, so a batch of clips from one visitor runs side by side.
@app.cls(image=gpu_image, gpu=['L4', 'T4', 'A10G'], timeout=1800, scaledown_window=15, max_containers=4, volumes={TEMP: temp})
class MusicRemover:
    @modal.enter()
    def load(self):
        import logging
        import onnxruntime as ort
        if hasattr(ort, 'preload_dlls'):
            ort.preload_dlls(directory='')
        from audio_separator.separator import Separator
        self.out_dir = Path('/tmp/madar-out')
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.separator = Separator(output_dir=str(self.out_dir), model_file_dir=MODELS, output_format='WAV', output_single_stem='Vocals', use_soundfile=True,
                                   log_level=logging.WARNING, mdx_params={'hop_length': 1024, 'segment_size': 256, 'overlap': 0.25, 'batch_size': 1, 'enable_denoise': False})
        self.separator.load_model(model_filename=MODEL)

    @modal.method()
    def run(self, data: bytes, ext: str, out: str) -> bytes:
        return _separate(self.separator, self.out_dir, data, ext, out, MAX_SECONDS)

    @modal.method()
    def run_upload(self, upload: str, ext: str, out: str, video: str):
        return _separate_upload(self.separator, self.out_dir, upload, ext, out, video, MAX_SECONDS)


@app.cls(image=gpu_image, gpu=['L4', 'T4', 'A10G'], timeout=1800, scaledown_window=15, max_containers=4, volumes={TEMP: temp})
class PreciseRemover:
    @modal.enter()
    def load(self):
        import logging
        from audio_separator.separator import Separator
        self.out_dir = Path('/tmp/madar-out-precise')
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.separator = Separator(output_dir=str(self.out_dir), model_file_dir=MODELS, output_format='WAV', output_single_stem='Vocals', use_soundfile=True,
                                   log_level=logging.WARNING, mdxc_params=MDXC_PARAMS, **STRONG_EXTRA)
        self.separator.load_model(model_filename=STRONG)

    @modal.method()
    def run(self, data: bytes, ext: str, out: str) -> bytes:
        return _separate(self.separator, self.out_dir, data, ext, out, STRONG_MAX_SECONDS)

    @modal.method()
    def run_upload(self, upload: str, ext: str, out: str, video: str):
        return _separate_upload(self.separator, self.out_dir, upload, ext, out, video, STRONG_MAX_SECONDS)


# Leftovers (pieces of an upload the phone never finished, results nobody downloaded) are
# removed after 12 hours.
@app.function(image=web_image, volumes={TEMP: temp}, schedule=modal.Period(hours=3), timeout=600)
def tidy():
    import time
    temp.reload()
    limit = time.time() - 12 * 3600
    for folder in ('up', 'out'):
        root = Path(TEMP) / folder
        if not root.exists():
            continue
        for item in root.iterdir():
            try:
                if item.stat().st_mtime < limit:
                    shutil.rmtree(item, ignore_errors=True) if item.is_dir() else item.unlink(missing_ok=True)
            except FileNotFoundError:
                pass
    temp.commit()


@app.function(image=web_image, timeout=300, max_containers=1, volumes={TEMP: temp})
@modal.concurrent(max_inputs=40)
@modal.asgi_app(label='madar-fast')
def web():
    import httpx
    from fastapi import FastAPI, Request
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse, Response
    import uuid

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    api.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=['GET', 'POST', 'PUT'], allow_headers=['Content-Type', 'Range', 'X-Madar-Ticket', 'X-Madar-Ext', 'X-Madar-Out', 'X-Madar-Model', 'X-Madar-Video', 'X-Madar-Size'], expose_headers=['X-Madar-In-Db', 'X-Madar-Out-Db', 'Content-Range', 'Content-Length'], max_age=600)
    not_ready = tuple(e for e in (TimeoutError, getattr(modal.exception, 'TimeoutError', None)) if e)

    def refuse(code, status):
        return JSONResponse({'error': code}, status_code=status)

    @api.get('/health')
    async def health():
        return {'ok': True, 'model': MODEL, 'precise': STRONG}

    @api.post('/submit')
    async def submit(request: Request):
        ticket = request.headers.get('x-madar-ticket', '')
        ext = request.headers.get('x-madar-ext', '').lower()
        out = request.headers.get('x-madar-out', 'm4a').lower()
        model = request.headers.get('x-madar-model', 'fast').lower()
        if not re.fullmatch(r'[a-f0-9]{48}', ticket) or ext not in IN_EXTS or out not in OUT or model not in ('fast', 'precise'):
            return refuse('BAD_REQUEST', 400)
        if int(request.headers.get('content-length') or 0) > MAX_BYTES:
            return refuse('TOO_LARGE', 413)
        body = await request.body()
        if not body or len(body) > MAX_BYTES:
            return refuse('TOO_LARGE' if body else 'EMPTY', 413 if body else 400)
        # The site decides who may use the GPU; an unknown, used or expired ticket stops here.
        try:
            async with httpx.AsyncClient(timeout=15) as client:
                check = await client.post(SITE + '/api/fast/redeem', json={'ticket': ticket})
            allowed = check.status_code == 200 and check.json().get('ok') is True
        except Exception:
            allowed = False
        if not allowed:
            return refuse('TICKET', 403)
        worker = PreciseRemover() if model == 'precise' else MusicRemover()
        call = await worker.run.spawn.aio(body, ext, out)
        return {'id': call.object_id}

    async def ticket_ok(ticket):
        try:
            async with httpx.AsyncClient(timeout=15) as client:
                check = await client.post(SITE + '/api/fast/redeem', json={'ticket': ticket})
            return check.status_code == 200 and check.json().get('ok') is True
        except Exception:
            return False

    async def refresh():
        # Another request may be writing a piece right now (reload refuses while files are open).
        for _ in range(5):
            try:
                await temp.reload.aio()
                return
            except Exception:
                import asyncio
                await asyncio.sleep(0.3)

    def upload_dir(upload):
        return Path(TEMP) / 'up' / upload

    # A whole file in pieces: start (spends the ticket), pieces, then finish (starts the GPU work).
    @api.post('/upload/start')
    async def upload_start(request: Request):
        ticket = request.headers.get('x-madar-ticket', '')
        size = int(request.headers.get('x-madar-size') or 0)
        if not re.fullmatch(r'[a-f0-9]{48}', ticket) or not 0 < size <= FILE_MAX_BYTES:
            return refuse('BAD_REQUEST' if size <= FILE_MAX_BYTES else 'TOO_LARGE', 400 if size <= FILE_MAX_BYTES else 413)
        if not await ticket_ok(ticket):
            return refuse('TICKET', 403)
        upload = uuid.uuid4().hex
        folder = upload_dir(upload)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'size').write_text(str(size))
        await temp.commit.aio()
        return {'upload': upload, 'chunk': CHUNK_BYTES}

    @api.put('/upload/{upload}/{index}')
    async def upload_piece(upload: str, index: int, request: Request):
        folder = upload_dir(upload)
        if not re.fullmatch(r'[a-f0-9]{32}', upload) or not 0 <= index < 200:
            return refuse('BAD_REQUEST', 400)
        if not folder.exists():
            await refresh()
            if not folder.exists():
                return refuse('NO_UPLOAD', 404)
        body = await request.body()
        if not body or len(body) > CHUNK_BYTES:
            return refuse('BAD_PIECE', 400)
        (folder / f'{index:05d}.part').write_bytes(body)
        await temp.commit.aio()
        return {'ok': True, 'index': index, 'bytes': len(body)}

    @api.post('/upload/{upload}/finish')
    async def upload_finish(upload: str, request: Request):
        ext = request.headers.get('x-madar-ext', '').lower()
        out = request.headers.get('x-madar-out', 'm4a').lower()
        model = request.headers.get('x-madar-model', 'fast').lower()
        video = request.headers.get('x-madar-video', '').lower()
        folder = upload_dir(upload)
        if not re.fullmatch(r'[a-f0-9]{32}', upload) or ext not in IN_EXTS or out not in OUT or model not in ('fast', 'precise') or (video and video not in VIDEO_OUTS):
            return refuse('BAD_REQUEST', 400)
        if not folder.exists():
            await refresh()
        try:
            expected = int((folder / 'size').read_text())
        except Exception:
            return refuse('NO_UPLOAD', 404)
        got = sum(p.stat().st_size for p in folder.glob('*.part'))
        if got != expected:
            return JSONResponse({'error': 'INCOMPLETE', 'got': got, 'expected': expected}, status_code=409)
        worker = PreciseRemover() if model == 'precise' else MusicRemover()
        call = await worker.run_upload.spawn.aio(upload, ext, out, video)
        return {'id': call.object_id}

    # A finished file, read in ranges (the phone downloads it in pieces too).
    @api.get('/file/{call_id}')
    async def file(call_id: str, request: Request):
        if not re.fullmatch(r'fc-[A-Za-z0-9]{10,40}', call_id):
            return refuse('BAD_REQUEST', 400)
        found = next((p for p in (Path(TEMP) / 'out').glob(call_id + '.*')), None) if (Path(TEMP) / 'out').exists() else None
        if not found:
            await refresh()
            found = next((p for p in (Path(TEMP) / 'out').glob(call_id + '.*')), None) if (Path(TEMP) / 'out').exists() else None
        if not found:
            return refuse('GONE', 404)
        size = found.stat().st_size
        start, end = 0, size - 1
        wanted = re.fullmatch(r'bytes=(\d+)-(\d*)', request.headers.get('range', ''))
        if wanted:
            start = int(wanted.group(1))
            end = min(int(wanted.group(2)) if wanted.group(2) else size - 1, size - 1, start + CHUNK_BYTES - 1)
        if start >= size:
            return refuse('RANGE', 416)
        with open(found, 'rb') as handle:
            handle.seek(start)
            body = handle.read(end - start + 1)
        kind = VIDEO_OUTS.get(found.suffix[1:]) or OUT.get(found.suffix[1:], (None, 'application/octet-stream'))[1]
        return Response(body, status_code=206, media_type=kind, headers={'Content-Range': f'bytes {start}-{end}/{size}', 'Cache-Control': 'no-store'})

    @api.post('/file/{call_id}/done')
    async def file_done(call_id: str):
        # The phone has the whole file: remove it from the server now.
        if re.fullmatch(r'fc-[A-Za-z0-9]{10,40}', call_id) and (Path(TEMP) / 'out').exists():
            for found in (Path(TEMP) / 'out').glob(call_id + '.*'):
                found.unlink(missing_ok=True)
            await temp.commit.aio()
        return {'ok': True}

    @api.get('/result/{call_id}')
    async def result(call_id: str, out: str = 'm4a'):
        if not re.fullmatch(r'fc-[A-Za-z0-9]{10,40}', call_id) or out not in OUT:
            return refuse('BAD_REQUEST', 400)
        try:
            data = await modal.FunctionCall.from_id(call_id).get.aio(timeout=0)
        except not_ready:
            try:
                on_gpu = await started.get.aio(call_id)
            except Exception:
                on_gpu = True
            return {'state': 'running' if on_gpu else 'queued'}
        except Exception as error:
            text = str(error)
            code = next((c for c in ('TOO_LONG', 'BAD_FORMAT', 'NO_UPLOAD') if c in text), 'FAILED')
            return JSONResponse({'state': 'error', 'error': code}, status_code=500)
        headers = {'Cache-Control': 'no-store'}
        if isinstance(data, dict) and data.get('file'):
            return {'state': 'done', 'file': True, 'size': data.get('size'), 'kind': data.get('kind'), 'ext': data.get('ext'), 'in_db': data.get('in_db'), 'out_db': data.get('out_db')}
        if isinstance(data, dict):
            for key, name in (('in_db', 'X-Madar-In-Db'), ('out_db', 'X-Madar-Out-Db')):
                if isinstance(data.get(key), (int, float)):
                    headers[name] = f'{data[key]:.1f}'
            data = data['data']
        return Response(data, media_type=OUT[out][1], headers=headers)

    @api.post('/cancel/{call_id}')
    async def cancel(call_id: str):
        # The page gives up on a call still waiting for a card; it must not start later and spend credit.
        if not re.fullmatch(r'fc-[A-Za-z0-9]{10,40}', call_id):
            return refuse('BAD_REQUEST', 400)
        try:
            await modal.FunctionCall.from_id(call_id).cancel.aio()
        except Exception:
            pass
        return {'ok': True}

    return api
