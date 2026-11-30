"""Build a GPT-SoVITS training set for one MementoMori character.

Every line the player already has for her is used, so the model is trained on
her real performance rather than a handful of stock greetings:

  * Memory chapter beats carry the Japanese script line for each clip, which is
    exactly the transcript GPT-SoVITS needs.
  * Home (Mypage) clips carry their caption in characters.json.

Clips are decoded to 32 kHz mono WAV (what GPT-SoVITS v2Pro/v5 expects), lightly
silence-trimmed, peak-normalised and dropped when they are too short, too long
or too quiet to teach anything.

Output:
  <out>/wav32k/*.wav
  <out>/dataset.list      path|speaker|ja|text
  <out>/metadata.json     per-clip duration / text / source
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from array import array
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public/assets/memento"
FFMPEG = Path(
    r"D:\Shiroha-Portable-1.3.6\tts\Shiroha\runtime-data\v1\runtime\bin\ffmpeg.exe"
)
SR = 32000

# 角色台词里这些符号不读，留着会污染音素。
_DROP = "「」『』（）()【】[]〈〉《》\u3000"


def log(msg: str) -> None:
    print(msg, flush=True)


def clean_text(value: str) -> str:
    text = str(value or "")
    text = text.replace("\r", "")
    text = re.sub(r"<[^>]+>", "", text)
    for ch in _DROP:
        text = text.replace(ch, "")
    text = re.sub(r"[ \t]+", "", text)
    text = re.sub(r"\n+", " ", text)
    return text.strip()


def speech_chars(text: str) -> str:
    return re.sub(r"[…。、！？!?,.\s・ー～〜\-—–「」『』（）()【】\[\]〈〉《》♡♪☆★]", "", text)


def decode(src: Path, dst: Path) -> bool:
    """Decode to 32 kHz mono PCM, then trim leading/trailing silence and
    normalise in numpy — the bundled ffmpeg has no silenceremove/loudnorm."""
    if dst.exists() and dst.stat().st_size > 2000:
        return True
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".raw.wav")
    cmd = [
        str(FFMPEG), "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(src), "-ac", "1", "-ar", str(SR), "-c:a", "pcm_s16le", str(tmp),
    ]
    proc = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if proc.returncode != 0 or not tmp.exists():
        log(f"    转码失败 {src.name}: {proc.stderr.decode('utf-8', 'replace')[-200:]}")
        return False
    try:
        import numpy as np
        import soundfile as sf

        data, rate = sf.read(str(tmp), dtype="float32")
        if data.ndim > 1:
            data = data.mean(axis=1)
        if rate != SR:
            idx = np.linspace(0, len(data) - 1, int(len(data) * SR / rate))
            data = np.interp(idx, np.arange(len(data)), data).astype(np.float32)
        # 首尾静音剪掉：留 40 ms 呼吸，免得训练听到硬切。
        window = max(1, int(SR * 0.02))
        frames = len(data) // window
        if frames:
            rms = np.sqrt(np.mean(data[: frames * window].reshape(frames, window) ** 2, axis=1))
            peak = float(rms.max()) if len(rms) else 0.0
            threshold = max(peak * 0.06, 0.0035)
            voiced = np.where(rms > threshold)[0]
            if len(voiced):
                start = max(0, (voiced[0] - 2) * window)
                end = min(len(data), (voiced[-1] + 3) * window)
                data = data[start:end]
        if len(data) < int(SR * 0.3):
            tmp.unlink(missing_ok=True)
            return False
        peak = float(np.max(np.abs(data))) or 1.0
        data = np.clip(data / peak * 0.92, -1.0, 1.0)
        sf.write(str(dst), data, SR, subtype="PCM_16")
    except Exception as exc:  # noqa: BLE001
        log(f"    处理失败 {src.name}: {str(exc)[:160]}")
        return False
    finally:
        tmp.unlink(missing_ok=True)
    return dst.exists() and dst.stat().st_size > 2000


def ffprobe_duration(path: Path) -> float:
    import soundfile as sf

    try:
        info = sf.info(str(path))
        return float(info.frames) / float(info.samplerate or SR)
    except Exception:  # noqa: BLE001
        return 0.0


def load_persona_prompts(character_id: str) -> dict[str, str]:
    """只信得过带日文原文的首页台词。

    本机只有中文文本资源（TextResourceZhCnMB），首页台词的日文原文并不在本地；
    强行用中文字幕训练，音素和音频会完全对不上。persona 档案里为每个角色保存了
    若干条「日本语音频 → 日文原文」的对照，这些可以直接用。
    """
    path = PUBLIC / "personas/voices.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}
    profile = (data.get("characters") or {}).get(character_id) or {}
    mapping: dict[str, str] = {}
    candidates = [profile] + list((profile.get("refs") or {}).values())
    for ref in candidates:
        source = str(ref.get("sourceAudio") or "")
        prompt = clean_text(ref.get("prompt") or "")
        if source and prompt:
            mapping[source] = prompt
    return mapping


def collect_character(character_id: str) -> list[dict]:
    roster = json.loads((PUBLIC / "characters.json").read_text(encoding="utf-8"))
    entry = next((c for c in roster["characters"] if c["id"] == character_id), None)
    if not entry:
        raise SystemExit(f"名册里没有 {character_id}")
    items: list[dict] = []
    ja_prompts = load_persona_prompts(character_id)

    # 首页语音：只有拿到日文原文的那几条才进训练集。
    for index, src in enumerate(entry.get("voices") or []):
        key = src[2:] if src.startswith("./") else src.lstrip("/")
        text = ja_prompts.get(key) or ja_prompts.get(src) or ""
        path = PUBLIC / (src[2:] if src.startswith("./") else src)
        items.append({
            "kind": "home", "index": index, "path": path,
            "text": clean_text(text), "source": src,
            "needs_text": True,
        })

    # 回忆语音：章节 beat 带原文
    memory_dir = PUBLIC / "memory/chapters" / character_id
    for chapter in sorted(memory_dir.glob("*.json")):
        data = json.loads(chapter.read_text(encoding="utf-8"))
        for beat in data.get("beats") or []:
            voice = beat.get("voice")
            if not voice:
                continue
            text = clean_text(" ".join(beat.get("text") or []))
            rel = voice[2:] if voice.startswith("./") else voice
            items.append({
                "kind": "memory",
                "index": f"{data.get('episode')}-{beat.get('index')}",
                "path": PUBLIC / "memory" / rel,
                "text": text,
                "source": voice,
            })
    return items


def main() -> int:
    parser = argparse.ArgumentParser(description="Build a GPT-SoVITS dataset for one character")
    parser.add_argument("--character", default="CHR_000140")
    parser.add_argument("--speaker", default="anemone")
    parser.add_argument("--out", default=r"D:\GPT-SoVITS\dataset\anemone")
    parser.add_argument("--min-seconds", type=float, default=1.2)
    parser.add_argument("--max-seconds", type=float, default=14.0)
    args = parser.parse_args()

    out = Path(args.out)
    wav_dir = out / "wav32k"
    wav_dir.mkdir(parents=True, exist_ok=True)

    items = collect_character(args.character)
    log(f"{args.character}：候选 {len(items)} 条（首页 {sum(1 for i in items if i['kind'] == 'home')} / "
        f"回忆 {sum(1 for i in items if i['kind'] == 'memory')}）")

    kept: list[dict] = []
    seen_text: dict[str, int] = {}
    skipped = {"missing": 0, "silent_text": 0, "no_jp_text": 0, "convert": 0, "duration": 0, "duplicate": 0}
    total_seconds = 0.0

    for n, item in enumerate(items, 1):
        if not item["path"].exists():
            skipped["missing"] += 1
            continue
        if len(speech_chars(item["text"])) < 2:
            skipped["no_jp_text" if item.get("needs_text") else "silent_text"] += 1
            continue
        name = f"{item['kind']}-{item['index']}".replace("/", "_")
        target = wav_dir / f"{args.character}_{name}.wav"
        if not decode(item["path"], target):
            skipped["convert"] += 1
            continue
        seconds = ffprobe_duration(target)
        if seconds < args.min_seconds or seconds > args.max_seconds:
            skipped["duration"] += 1
            target.unlink(missing_ok=True)
            continue
        key = item["text"]
        if key in seen_text:
            skipped["duplicate"] += 1
            target.unlink(missing_ok=True)
            continue
        seen_text[key] = 1
        total_seconds += seconds
        kept.append({
            "wav": str(target).replace("\\", "/"),
            "text": item["text"],
            "source": item["source"],
            "kind": item["kind"],
            "seconds": round(seconds, 2),
        })
        if n % 25 == 0:
            log(f"  {n}/{len(items)} · 保留 {len(kept)} 条 / {total_seconds / 60:.1f} 分钟")

    list_path = out / "dataset.list"
    with list_path.open("w", encoding="utf-8") as fh:
        for row in kept:
            fh.write(f"{row['wav']}|{args.speaker}|ja|{row['text']}\n")

    meta = {
        "character": args.character,
        "speaker": args.speaker,
        "sampleRate": SR,
        "clips": kept,
        "skipped": skipped,
        "totalSeconds": round(total_seconds, 1),
        "totalMinutes": round(total_seconds / 60, 1),
    }
    (out / "metadata.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")

    log(f"保留 {len(kept)} 条 / {meta['totalMinutes']} 分钟")
    log(f"跳过：{skipped}")
    log(f"清单：{list_path}")
    return 0 if kept else 1


if __name__ == "__main__":
    sys.exit(main())
