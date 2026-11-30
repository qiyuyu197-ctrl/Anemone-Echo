"""Fetch the GPT-SoVITS pretrained assets needed for v5 training/inference.

The machine already has a working GPT-SoVITS checkout plus a CUDA torch env,
but is missing the BERT text encoder and the whole gsv-v5-pretrained folder.
hf-mirror throttles a single connection hard, so files are pulled with parallel
HTTP range requests; ModelScope is used where the same file exists there.
"""
from __future__ import annotations

import argparse
import os
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TARGET = Path(r"D:\sp\gpt-sovits-train\GPT-SoVITS\GPT_SoVITS\pretrained_models")

HF = "https://hf-mirror.com/lj1995/GPT-SoVITS/resolve/main/"
MS = "https://modelscope.cn/api/v1/models/AI-ModelScope/GPT-SoVITS/repo?Revision=master&FilePath="

_lock = threading.RLock()
_t0 = time.time()


def log(msg: str) -> None:
    with _lock:
        print(f"[{time.time() - _t0:7.1f}s] {msg}", flush=True)


def head_size(url: str) -> int:
    """ModelScope/HF both answer HEAD poorly; ask for the first byte and read the
    Content-Range header (or fall back to Content-Length), then drain the body
    so the connection is not left half-open."""
    req = urllib.request.Request(
        url, headers={"Range": "bytes=0-0", "User-Agent": "Mozilla/5.0"}
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        total = resp.headers.get("Content-Range")
        length = resp.headers.get("Content-Length")
        try:
            resp.read()
        except Exception:  # noqa: BLE001
            pass
    if total and "/" in total:
        return int(total.rsplit("/", 1)[1])
    if length:
        return int(length)
    raise RuntimeError(f"无法确定大小：{url}")


def fetch_range(url: str, start: int, end: int) -> bytes:
    last = None
    for attempt in range(5):
        try:
            req = urllib.request.Request(
                url, headers={"Range": f"bytes={start}-{end}", "User-Agent": "Mozilla/5.0"}
            )
            with urllib.request.urlopen(req, timeout=120) as resp:
                data = resp.read()
            if len(data) != end - start + 1:
                raise ValueError(f"短读 {len(data)} != {end - start + 1}")
            return data
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(0.6 * (attempt + 1))
    raise RuntimeError(f"分片失败 {start}-{end}: {last}")


def download(url: str, out: Path, workers: int = 16, chunk_mb: int = 4) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists() and out.stat().st_size > 0:
        expected = None
        try:
            expected = head_size(url)
        except Exception:  # noqa: BLE001
            pass
        if expected is None or out.stat().st_size == expected:
            log(f"  已存在，跳过：{out.name}（{out.stat().st_size / 1e6:.1f} MB）")
            return out
        log(f"  大小不符（{out.stat().st_size} vs {expected}），重新下载")

    total = head_size(url)
    chunk = chunk_mb * 1024 * 1024
    ranges = [(start, min(start + chunk - 1, total - 1)) for start in range(0, total, chunk)]
    log(f"  下载 {out.name}：{total / 1e6:.1f} MB，{len(ranges)} 片，{workers} 并发")

    parts = Path(str(out) + ".parts")
    parts.mkdir(parents=True, exist_ok=True)
    done = {"bytes": 0}
    started = time.time()

    def work(index: int) -> None:
        start, end = ranges[index]
        part = parts / f"{index:05d}"
        if part.exists() and part.stat().st_size == end - start + 1:
            with _lock:
                done["bytes"] += part.stat().st_size
            return
        data = fetch_range(url, start, end)
        part.write_bytes(data)
        with _lock:
            done["bytes"] += len(data)
            if index % 20 == 0:
                elapsed = time.time() - started
                rate = done["bytes"] / elapsed / 1e6 if elapsed else 0
                left = (total - done["bytes"]) / 1e6 / rate / 60 if rate else 0
                log(f"    {done['bytes'] / 1e6:7.1f}/{total / 1e6:.1f} MB · {rate:.2f} MB/s · 剩余约 {left:.1f} 分钟")

    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(work, range(len(ranges))))

    tmp = Path(str(out) + ".tmp")
    with tmp.open("wb") as fh:
        for index in range(len(ranges)):
            fh.write((parts / f"{index:05d}").read_bytes())
    os.replace(tmp, out)
    import shutil

    shutil.rmtree(parts, ignore_errors=True)
    log(f"  完成 {out.name}：{out.stat().st_size / 1e6:.1f} MB")
    return out


JOBS = [
    # (本地相对路径, HF 路径, ModelScope 路径或 None, workers)
    ("chinese-roberta-wwm-ext-large/config.json", "chinese-roberta-wwm-ext-large/config.json",
     "chinese-roberta-wwm-ext-large%2Fconfig.json", 4),
    ("chinese-roberta-wwm-ext-large/tokenizer.json", "chinese-roberta-wwm-ext-large/tokenizer.json",
     "chinese-roberta-wwm-ext-large%2Ftokenizer.json", 4),
    ("chinese-roberta-wwm-ext-large/vocab.txt", "chinese-roberta-wwm-ext-large/vocab.txt",
     "chinese-roberta-wwm-ext-large%2Fvocab.txt", 4),
    ("chinese-roberta-wwm-ext-large/pytorch_model.bin", "chinese-roberta-wwm-ext-large/pytorch_model.bin",
     "chinese-roberta-wwm-ext-large%2Fpytorch_model.bin", 12),
    ("gsv-v5-pretrained/vocoder.pth", "gsv-v5-pretrained/vocoder.pth", None, 16),
    ("gsv-v5-pretrained/s2Gv5turbo.pth", "gsv-v5-pretrained/s2Gv5turbo.pth", None, 16),
    ("gsv-v5-pretrained/s2Gv5dev.pth", "gsv-v5-pretrained/s2Gv5dev.pth", None, 16),
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", default="", help="逗号分隔的关键字过滤")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    filters = [x.strip() for x in args.only.split(",") if x.strip()]

    for rel, hf_path, ms_path, workers in JOBS:
        if filters and not any(f in rel for f in filters):
            continue
        out = TARGET / rel
        if out.exists() and out.stat().st_size > 1000:
            log(f"跳过（已存在）：{rel}")
            continue
        if args.dry_run:
            log(f"would fetch {rel}")
            continue
        try:
            if ms_path:
                download(MS + ms_path, out, workers=workers)
            else:
                download(HF + hf_path, out, workers=workers)
        except Exception as exc:  # noqa: BLE001
            log(f"失败 {rel}：{str(exc)[:200]}")
            if ms_path:
                log("  改用 hf-mirror 重试…")
                try:
                    download(HF + hf_path, out, workers=workers)
                except Exception as exc2:  # noqa: BLE001
                    log(f"  仍然失败：{str(exc2)[:200]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
