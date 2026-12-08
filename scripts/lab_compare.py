"""One-off model comparison on Modal (not part of the site): separates one clip with several
vocal models on the same L4 card and reports the separation time of each.

    modal run scripts/lab_compare.py --src in.flac --out results/

Runs as a temporary app; nothing is deployed and nothing is kept on Modal afterwards.
"""
import time
from pathlib import Path

import modal

MODELS = {
    'A_fast_mdx': 'UVR-MDX-NET-Voc_FT.onnx',
    'B_precise_viperx': 'model_bs_roformer_ep_317_sdr_12.9755.ckpt',
    'C_kim_ft2_bleedless': 'mel_band_roformer_kim_ft2_bleedless_unwa.ckpt',
    'D_revive_v2': 'bs_roformer_vocals_revive_v2_unwa.ckpt',
}
MDXC_PARAMS = {'segment_size': 256, 'override_model_segment_size': False, 'batch_size': 1, 'overlap': 2, 'pitch_shift': 0}

app = modal.App('madar-lab-compare')
image = (
    modal.Image.debian_slim(python_version='3.11')
    .apt_install('ffmpeg')
    .pip_install('audio-separator[gpu]==0.48.0', 'onnxruntime-gpu[cuda,cudnn]==1.23.2', 'numpy==2.2.6', 'numba==0.61.2', 'nvidia-cublas-cu12>=12,<13', 'soundfile')
)


@app.function(image=image, gpu='L4', timeout=1800)
def compare(audio: bytes) -> dict:
    import logging
    import numpy as np
    import soundfile as sf
    from audio_separator.separator import Separator
    from audio_separator.separator.ensembler import Ensembler

    work = Path('/tmp/lab'); work.mkdir(exist_ok=True)
    src = work / 'in.flac'; src.write_bytes(audio)
    results, timing = {}, {}
    for key, name in MODELS.items():
        out = work / key; out.mkdir(exist_ok=True)
        sep = Separator(model_file_dir='/tmp/models', output_dir=str(out), output_format='FLAC',
                        mdxc_params=MDXC_PARAMS, use_autocast=True, log_level=logging.WARNING)
        t0 = time.time(); sep.load_model(model_filename=name); load = time.time() - t0
        sep.separate(str(src))  # warm-up on the GPU, not timed
        for f in out.glob('*'): f.unlink()
        t0 = time.time(); files = sep.separate(str(src)); took = time.time() - t0
        found = [p for p in out.glob('*') if p.is_file()]
        vocal = next((p for p in found if '(Vocals)' in p.name or 'ocals' in p.name), found[0]) if found else Path(files[0])
        results[key] = vocal.read_bytes()
        timing[key] = {'separate_s': round(took, 2), 'load_s': round(load, 1)}
        print(key, timing[key], flush=True)
    # The community "vocal clean" recipe: the quieter of the two bleedless models in every
    # frequency bin, which keeps only what both agree is voice.
    import io
    t0 = time.time()
    waves = [sf.read(io.BytesIO(results[k]))[0].T for k in ('C_kim_ft2_bleedless', 'D_revive_v2')]
    sr = sf.info(io.BytesIO(results['C_kim_ft2_bleedless'])).samplerate
    n = min(w.shape[-1] for w in waves)
    mixed = Ensembler(logging.getLogger('lab'), algorithm='min_fft').ensemble([w[..., :n] for w in waves])
    buf = io.BytesIO(); sf.write(buf, np.asarray(mixed).T, sr, format='FLAC'); results['E_clean_C_plus_D'] = buf.getvalue()
    timing['E_clean_C_plus_D'] = {'separate_s': round(timing['C_kim_ft2_bleedless']['separate_s'] + timing['D_revive_v2']['separate_s'] + time.time() - t0, 2)}
    return {'files': results, 'timing': timing}


@app.local_entrypoint()
def main(src: str, out: str):
    import json
    res = compare.remote(Path(src).read_bytes())
    dest = Path(out); dest.mkdir(parents=True, exist_ok=True)
    for key, data in res['files'].items():
        (dest / f'{key}.flac').write_bytes(data)
    (dest / 'timing.json').write_text(json.dumps(res['timing'], indent=1))
    print(json.dumps(res['timing'], indent=1))
