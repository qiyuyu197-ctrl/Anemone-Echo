"""Second pass: warm up first, then compare sample_steps / parallel_infer with
per-frame MFCC distance so "same quality" is measured, not assumed."""
from __future__ import annotations

import itertools
import json
import time
import urllib.request
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf

OUT = Path(r"D:\GPT-SoVITS\dataset\anemone\logs\bench2")
OUT.mkdir(parents=True, exist_ok=True)
REF = Path(r"D:\Anemone-Echo\public\assets\memento\personas\refs\CHR_000140.wav")
PROMPT = "ああ、いつ視ても素敵よ……。大切な大切な、愛しいあなた……。"
TEXT = "おかえりなさい。今日は少し疲れているみたいね。ゆっくりでいいから、話して聞かせて？"

BASE = {
    "text": TEXT,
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
    "parallel_infer": False,
    "streaming_mode": False,
    "media_type": "wav",
}

VARIANTS = {
    "steps32": {"sample_steps": 32},
    "steps8": {"sample_steps": 8},
    "steps4": {"sample_steps": 4},
    "steps4_parallel": {"sample_steps": 4, "parallel_infer": True},
}
SEEDS = [100140, 777, 4242]


def synth(extra: dict, seed: int) -> tuple[Path, float]:
    body = {**BASE, **extra, "seed": seed}
    req = urllib.request.Request(
        "http://127.0.0.1:9880/tts",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    started = time.time()
    with urllib.request.urlopen(req, timeout=600) as resp:
        raw = resp.read()
    return raw, time.time() - started


def mfcc_frames(path: Path):
    data, sr = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    y = librosa.util.normalize(data)
    mfcc = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=20, hop_length=512)
    f0, _, _ = librosa.pyin(y, fmin=60, fmax=600, sr=sr, frame_length=2048)
    return mfcc, f0, len(data) / sr


def frame_distance(a, b) -> float:
    # 对齐到较短的帧数，逐帧 MFCC 的 L1 距离（dB 量级，越小越像）
    n = min(a.shape[1], b.shape[1])
    if n < 10:
        return float("nan")
    return float(np.mean(np.abs(a[:, :n] - b[:, :n])))


# 预热：第一次请求要建图 / 编码参考音，不计入统计
synth({"sample_steps": 4}, 1)

rows = {}
for name, extra in VARIANTS.items():
    times = []
    feats = []
    for seed in SEEDS:
        raw, elapsed = synth(extra, seed)
        path = OUT / f"{name}_s{seed}.wav"
        path.write_bytes(raw)
        mfcc, f0, dur = mfcc_frames(path)
        times.append(elapsed)
        feats.append({"mfcc": mfcc, "f0": f0, "dur": dur})
    rows[name] = {"times": times, "mean": round(sum(times) / len(times), 2), "feats": feats}
    print(f"{name:16s} mean={rows[name]['mean']:6.2f}s  runs={[round(t,2) for t in times]}")

print("\n=== 与当前（steps32, seed 100140）的差异 ===")
ref = rows["steps32"]["feats"][0]
for name, row in rows.items():
    dists = []
    durs = []
    for feat in row["feats"]:
        dists.append(frame_distance(ref["mfcc"], feat["mfcc"]))
        durs.append(round(abs(ref["dur"] - feat["dur"]), 2))
    print(f"{name:16s} mfcc帧距={np.mean(dists):6.2f}  时长差={durs}  时长={[round(f['dur'],2) for f in row['feats']]}")

summary = {name: {"mean_seconds": row["mean"], "times": [round(t, 2) for t in row["times"]]}
           for name, row in rows.items()}
(OUT / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
print("\nwrote", OUT / "summary.json")
