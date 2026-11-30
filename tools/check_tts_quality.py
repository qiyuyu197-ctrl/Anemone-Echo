"""Is 4-step output measurably worse than 32-step?

Compares with DTW-aligned mel-cepstral distortion (MCD, dB): if
MCD(steps4 vs steps32) is no worse than MCD(steps32 vs another seed), the step
count is inside normal sampling variance rather than a quality drop.
"""
from __future__ import annotations

import itertools
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf

BENCH = Path(r"D:\GPT-SoVITS\dataset\anemone\logs\bench2")


def mfcc(path: Path):
    data, sr = sf.read(str(path), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    y = librosa.util.normalize(data)
    return librosa.feature.mfcc(y=y, sr=sr, n_mfcc=20, hop_length=512), len(data) / sr


def mcd_db(a, b) -> float:
    # DTW 对齐后逐帧 MFCC L1 的常用换算（MCD）
    cost, wp = librosa.sequence.dtw(X=a, Y=b, metric="euclidean")
    path = wp[::-1]
    diffs = [np.abs(a[:, i] - b[:, j]) for i, j in path]
    return float(np.mean(diffs) * (10.0 / np.log(10)) * np.sqrt(2))


pairs = []
files = {p.stem: p for p in BENCH.glob("*.wav")}
for name in sorted(files):
    pairs.append(name)

groups = {"steps32": [], "steps8": [], "steps4": []}
for name, path in files.items():
    for key in groups:
        if name.startswith(key + "_s"):
            groups[key].append(name)

print("files:", {k: len(v) for k, v in groups.items()})

def cross(group_a, group_b, same_seed=False):
    out = []
    for a in groups[group_a]:
        for b in groups[group_b]:
            if same_seed and a.split("_s")[1] != b.split("_s")[1]:
                continue
            ma, da = mfcc(files[a])
            mb, db = mfcc(files[b])
            out.append((round(mcd_db(ma, mb), 2), a, b, round(abs(da - db), 2)))
    return out


base = cross("steps32", "steps32")  # 不同 seed 的 32 步之间
noise = [x[0] for x in base if x[1] != x[2]]
print(f"\n32步 vs 32步(换 seed)  MCD={noise}  平均 {np.mean(noise):.2f} dB  ← 正常采样波动")

for key in ("steps8", "steps4"):
    same = [x[0] for x in cross("steps32", key, same_seed=True)]
    anyseed = [x[0] for x in cross("steps32", key)]
    print(f"32步 vs {key}(同 seed)   MCD={same}  平均 {np.mean(same):.2f} dB")
    print(f"32步 vs {key}(任意 seed) MCD 平均 {np.mean(anyseed):.2f} dB")
