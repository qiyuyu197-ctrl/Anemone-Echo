"""Import the English (US) dub of MementoMori character voices.

The game ships a full US dub that the web/desktop player never imported:
  * Memory  : Voice/US/Character/<CHR>/Memory/MEM_xxxxxx/MV_US_<CHR>_<ep>_<line>.ogg
  * Mypage  : Voice/US/Character/<CHR>/Common/CV_US_<CHR>_Mypage_00x.ogg

The local Addressables runtime catalog lists every one of them, and each clip
sits in its own single-asset bundle on the CDN.  This tool resolves the bundle
for a clip, downloads it (cached, resumable), pulls the AudioClip out with
UnityPy and re-encodes it to the same Vorbis profile the Japanese dub uses, so
the player can swap languages without any transcode at runtime.

Output layout mirrors the Japanese dub exactly:

  public/assets/memento/memory/voice/<CHR>/<ep>/<line>.ogg        (JP, existing)
  public/assets/memento/memory/voice_us/<CHR>/<ep>/<line>.ogg     (US, this tool)
  public/assets/memento/characters/<CHR>/voice/CV_JP_...ogg       (JP, existing)
  public/assets/memento/characters/<CHR>/voice/CV_US_...ogg       (US, this tool)

Usage:
  py tools/import_us_voice.py                 # import everything missing
  py tools/import_us_voice.py --only memory   # Memory clips only
  py tools/import_us_voice.py --only mypage   # Home (Mypage) clips only
  py tools/import_us_voice.py --characters CHR_000140,CHR_000001
  py tools/import_us_voice.py --workers 24 --encode-workers 4
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

LOCAL_LOW = Path(os.environ.get("USERPROFILE", "")) / "AppData/LocalLow/BankOfInnovation/MementoMori-Windows"
CATALOGS = [
    LOCAL_LOW / "com.unity.addressables/1511734153.json",
    LOCAL_LOW / "com.unity.addressables/748408189.json",
]
CDN_ROOT = "https://cdn-mememori.akamaized.net/asset/MementoMori/Win64/"
ROOT = Path(__file__).resolve().parent.parent
DEST_MEMORY = ROOT / "public/assets/memento/memory/voice_us"
DEST_MYPAGE = ROOT / "public/assets/memento/characters"
CACHE = ROOT / ".cache/us-voice"
BUNDLES = CACHE / "bundles"
WAV = CACHE / "wav"
FFMPEG = Path(
    r"D:\Shiroha-Portable-1.3.6\tts\Shiroha\runtime-data\v1\runtime\bin\ffmpeg.exe"
)

MEMORY_RE = re.compile(
    r"/Voice/US/Character/(CHR_\d{6})/Memory/MEM_(\d{6})/MV_US_\d{6}_(\d{2})_(\d{3})\.ogg$"
)
MYPAGE_RE = re.compile(r"/Voice/US/Character/(CHR_\d{6})/Common/CV_US_\d{6}_(Mypage_\d{3})\.ogg$")

_lock = threading.Lock()
_t0 = time.time()
_done = {"ok": 0, "skip": 0, "fail": 0, "bytes": 0}


def log(message: str) -> None:
    with _lock:
        print(f"[{time.time() - _t0:7.1f}s] {message}", flush=True)


def pick_catalog() -> Path:
    for path in CATALOGS:
        if path.exists() and path.stat().st_size > 1000:
            return path
    raise SystemExit("找不到本机 Addressables 运行时 catalog；请先让游戏完成一次资源更新。")


def load_catalog():
    try:
        from addressablestools import parse_json
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"缺少 addressablestools：py -m pip install addressablestools（{exc}）")
    path = pick_catalog()
    log(f"解析 catalog：{path.name}（{path.stat().st_size / 1e6:.0f} MB）…")
    data = parse_json(path.read_text(encoding="utf-8"))
    locations = list(data.iter_locations())
    log(f"catalog 就绪：{len(locations):,} 个资源")

    def bundle_for(loc) -> str:
        resources = data.resources.get(loc.dependency_key)
        for res in resources or []:
            name = str(res.primary_key or "")
            if name.endswith(".bundle"):
                return name
        return ""

    memory: dict[tuple[str, int, int], str] = {}
    mypage: dict[tuple[str, str], str] = {}
    for loc in locations:
        internal = str(loc.internal_id)
        match = MEMORY_RE.search(internal)
        if match:
            key = (match.group(1), int(match.group(3)), int(match.group(4)))
            memory[key] = bundle_for(loc)
            continue
        match = MYPAGE_RE.search(internal)
        if match:
            mypage[(match.group(1), match.group(2))] = bundle_for(loc)
    return memory, mypage


def download_bundle(name: str) -> Path:
    BUNDLES.mkdir(parents=True, exist_ok=True)
    target = BUNDLES / name
    if target.exists() and target.stat().st_size > 0:
        return target
    url = CDN_ROOT + name
    last = None
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=60) as response:
                data = response.read()
            if not data:
                raise ValueError("empty response")
            tmp = target.with_suffix(target.suffix + f".{os.getpid()}.{threading.get_ident()}.part")
            tmp.write_bytes(data)
            os.replace(tmp, target)
            return target
        except Exception as exc:  # noqa: BLE001 - retry network
            last = exc
            time.sleep(0.4 * (attempt + 1))
    raise RuntimeError(f"下载失败 {name}: {last}")


def extract_wav(bundle: Path) -> Path:
    WAV.mkdir(parents=True, exist_ok=True)
    target = WAV / (bundle.stem + ".wav")
    if target.exists() and target.stat().st_size > 1000:
        return target
    import UnityPy  # 延迟导入：只有真正要解码时才需要

    env = UnityPy.load(str(bundle))
    for obj in env.objects:
        if obj.type.name != "AudioClip":
            continue
        clip = obj.read()
        samples = clip.samples
        if not isinstance(samples, dict) or not samples:
            continue
        data = next(iter(samples.values()))
        tmp = target.with_suffix(f".{os.getpid()}.part.wav")
        tmp.write_bytes(data)
        os.replace(tmp, target)
        return target
    raise RuntimeError(f"bundle 里没有 AudioClip：{bundle.name}")


def encode_ogg(wav: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() and target.stat().st_size > 1000:
        return
    tmp = target.with_suffix(".ogg.part.ogg")
    if FFMPEG.exists():
        cmd = [
            str(FFMPEG), "-hide_banner", "-loglevel", "error", "-y",
            "-i", str(wav),
            "-c:a", "libvorbis", "-q:a", "4", "-ac", "1", "-ar", "48000",
            str(tmp),
        ]
        proc = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.decode("utf-8", "replace")[-400:])
    else:
        shutil.copy2(wav, tmp)
    os.replace(tmp, target)


def import_one(job: tuple[str, Path, str]) -> str:
    """job = (bundle name, destination ogg path, label)."""
    bundle_name, target, label = job
    if target.exists() and target.stat().st_size > 2000:
        with _lock:
            _done["skip"] += 1
        return "skip"
    try:
        bundle = download_bundle(bundle_name)
        wav = extract_wav(bundle)
        encode_ogg(wav, target)
        with _lock:
            _done["ok"] += 1
            _done["bytes"] += target.stat().st_size
        return "ok"
    except Exception as exc:  # noqa: BLE001 - report and continue
        with _lock:
            _done["fail"] += 1
        log(f"  失败 {label}：{str(exc)[:180]}")
        return "fail"


def build_jobs(memory, mypage, only: str, characters: set[str] | None) -> list[tuple[str, Path, str]]:
    jobs: list[tuple[str, Path, str]] = []
    if only in ("all", "memory"):
        for (cid, episode, line), bundle in sorted(memory.items()):
            if characters and cid not in characters:
                continue
            if not bundle:
                continue
            target = DEST_MEMORY / cid / f"{episode:02d}" / f"{line:03d}.ogg"
            jobs.append((bundle, target, f"{cid}/{episode:02d}/{line:03d}"))
    if only in ("all", "mypage"):
        for (cid, name), bundle in sorted(mypage.items()):
            if characters and cid not in characters:
                continue
            if not bundle:
                continue
            target = DEST_MYPAGE / cid / "voice" / f"CV_US_{cid.split('_')[1]}_{name}.ogg"
            jobs.append((bundle, target, f"{cid}/{name}"))
    return jobs


def prune_wav_cache(jobs_total: int) -> None:
    """WAV intermediates are large; keep the cache tidy once everything is encoded."""
    if jobs_total < 500:
        return
    total = 0
    files = 0
    for path in WAV.glob("*.wav"):
        try:
            total += path.stat().st_size
            files += 1
        except OSError:
            continue
    # 只有全部任务完成后才会走到这里：WAV 中间产物可以整体丢弃。
    if files:
        shutil.rmtree(WAV, ignore_errors=True)
        log(f"清理 WAV 中间产物：{files} 个 / {total / 1e9:.2f} GB")


def main() -> int:
    parser = argparse.ArgumentParser(description="Import the MementoMori US character voice dub")
    parser.add_argument("--only", choices=["all", "memory", "mypage"], default="all")
    parser.add_argument("--characters", default="", help="逗号分隔的 CHR_000xxx；默认全部")
    parser.add_argument("--workers", type=int, default=24)
    parser.add_argument("--encode-workers", type=int, default=4)
    parser.add_argument("--keep-wav", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    characters = {
        item.strip().upper() for item in args.characters.split(",") if item.strip()
    } or None
    memory, mypage = load_catalog()
    log(f"catalog 中 US 回忆语音 {len(memory):,} 条 / 首页语音 {len(mypage):,} 条")
    jobs = build_jobs(memory, mypage, args.only, characters)
    log(f"待处理 {len(jobs):,} 条（已存在的会跳过）")
    if args.dry_run:
        for _, target, label in jobs[:10]:
            print(f"  {label} -> {target.relative_to(ROOT)}")
        return 0
    if not jobs:
        return 0

    started = time.time()
    try:
        with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            futures = {pool.submit(import_one, job): job for job in jobs}
            for index, future in enumerate(as_completed(futures), 1):
                future.result()
                if index % 250 == 0 or index == len(jobs):
                    elapsed = time.time() - started
                    rate = index / elapsed if elapsed else 0
                    left = (len(jobs) - index) / rate / 60 if rate else 0
                    with _lock:
                        done = dict(_done)
                    log(
                        f"  {index:,}/{len(jobs):,} · 新增 {done['ok']:,} · 跳过 {done['skip']:,}"
                        f" · 失败 {done['fail']:,} · {rate:.1f} 条/秒 · 剩余约 {left:.0f} 分钟"
                    )
    finally:
        pass

    with _lock:
        done = dict(_done)
    log(
        f"完成：新增 {done['ok']:,} 条，跳过 {done['skip']:,} 条，失败 {done['fail']:,} 条，"
        f"写入 {done['bytes'] / 1e6:.1f} MB"
    )
    if not args.keep_wav:
        prune_wav_cache(len(jobs))
    summary = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": "MementoMori Addressables Voice/US (CDN single-asset bundles)",
        "memoryClips": sum(1 for path in DEST_MEMORY.rglob("*.ogg")),
        "mypageClips": len(list(DEST_MYPAGE.glob("CHR_*/voice/CV_US_*.ogg"))),
        "imported": done["ok"],
        "skipped": done["skip"],
        "failed": done["fail"],
    }
    out = ROOT / "public/assets/memento/us-voice.json"
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"清单写入 {out.relative_to(ROOT)}：回忆 {summary['memoryClips']:,} 条 / 首页 {summary['mypageClips']:,} 条")
    return 0 if done["fail"] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
