"""Benchmark GPT-SoVITS v5 inference settings against the same reference voice.

Sends identical text/reference to the local /tts endpoint, varying only the
sampling knobs, then compares time and audio similarity so we can speed things
up without changing what she sounds like.
"""
from __future__ import annotations

import json
import time
import urllib.request
from pathlib import Path

import numpy as np
import soundfile as sf

OUT = Path(r"D:\GPT-SoVITS\dataset\anemone\logs\bench")
OUT.mkdir(parents=True, exist_ok=True)
REF = Path(r"D:\Anemone-Echo\public\assets\memento\personas\refs\CHR_000140.wav")
PROMPT = "ああ、いつ視ても素敵よ……。大切な大切な、愛しいあなた……。"
TEXTS = [
    ("short", "おかえりなさい。今日は少し疲れているみたいね。"),
    ("mid", "もう夜遅いのに、まだ起きているの？少し休みましょうか、ね？"),
]

BASE = {
    "text_lang": "ja",
    "ref_audio_path": str(REF),
    "prompt_text": PROMPT,
    "prompt_lang": "ja",
    "top_k": 5,
    "top_p": 1,
    "temperature": 0.6,
    "repetition_penalty": 1.35,
    "speed_factor": 1.0,
    "text_split_method": "cut5",
    "fragment_interval": 0.2,
    "seed": 100140,
    "parallel_infer": False,
    "streaming_mode": False,
    "media_type": "wav",
}

VARIANTS = {
    "A_steps32_now": {"sample_steps": 32},
    "B_steps4_default": {"sample_steps": 4},
    "C_steps32_cache8": {"sample_steps": 32, "cache_dit": "f8"},
    "D_steps8": {"sample_steps": 8},
    "E_steps4_cut0": {"sample_steps": 4, "text_split_method": "cut0"},
}


def synth(name: str, text: str, extra: dict) -> Path:
    body = {**BASE, **extra, "text": text}
    req = urllib.request.Request(
        "http://127.0.0.1:9880/tts",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    started = time.time()
    with urllib.request.urlopen(req, timeout=600) as resp:
        raw = resp.read()
    elapsed = time.time() - started
    path = OUT / f"{name}.wav"
    path.write_bytes(raw)
    return path, elapsed


def metrics(path: Path):
    import librosa

    data, sr = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    duration = len(data) / sr
    y = librosa.util.normalize(data)
    f0, _, _ = librosa.pyin(y, fmin=60, fmax=600, sr=sr, frame_length=2048)
    f0v = f0[~np.isnan(f0)]
    mfcc = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=20, hop_length=512)
    return {
        "sr": sr,
        "duration": round(duration, 2),
        "f0_med": round(float(np.median(f0v)), 1) if len(f0v) else 0,
        "mfcc": mfcc.mean(axis=1),
    }


def similarity(a, b):
    # 时长差 + MFCC 平均向量的余弦相似度（音色是否保持一致）
    cos = float(np.dot(a["mfcc"], b["mfcc"]) / (np.linalg.norm(a["mfcc"]) * np.linalg.norm(b["mfcc"])))
    return round(cos, 4), round(abs(a["duration"] - b["duration"]), 2)


results = {}
for tag, text in TEXTS:
    results[tag] = {}
    for name, extra in VARIANTS.items():
        path, elapsed = synth(f"{tag}_{name}", text, extra)
        m = metrics(path)
        results[tag][name] = {"seconds": round(elapsed, 2), **{k: v for k, v in m.items() if k != "mfcc"}, "mfcc": m["mfcc"]}

for tag in results:
    print(f"\n=== {tag} ===")
    base = results[tag]["A_steps32_now"]
    for name, row in results[tag].items():
        cos, ddur = similarity(base, row)
        print(f"  {name:20s} {row['seconds']:6.2f}s  dur={row['duration']:5.2f}s  f0={row['f0_med']:6.1f}  "
              f"mfcc-cos={cos}  Δdur={ddur}")

summary = {
    tag: {name: {"seconds": row["seconds"], "duration": row["duration"]} for name, row in rows.items()}
    for tag, rows in results.items()
}
(OUT / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
print("\nwrote", OUT / "summary.json")
