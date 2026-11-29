#!/usr/bin/env python3
"""
Anemone Echo asset builder
--------------------------
Rebuilds the complete MementoMori "Memory" theatre archive from the local game
installation / Addressables CDN, and writes the roster audit data used by the
"Game Sync" page.

Outputs (all paths relative to the project):
  public/assets/memento/memory/manifest.json
  public/assets/memento/memory/chapters/<CHR>/<ep>.json
  public/assets/memento/memory/voice/<CHR>/<ep>/<line>.ogg
  public/assets/memento/memory/stories/<CHR>.json
  public/assets/memento/memory/audit.json

The script is resumable. Existing chapters/voices are skipped. Set
ANEMONE_FORCE=1 to rebuild everything.
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from memory_timeline import attach_timeline

try:
    import msgpack
    import UnityPy
    from addressablestools import parse_json
except Exception as exc:  # pragma: no cover - tooling check
    raise SystemExit(
        "缺少导入依赖。请先执行：py -m pip install UnityPy msgpack addressablestools\n"
        f"原始错误：{exc}"
    )

ROOT = Path(r"D:\Anemone-Echo")
LUCKY = Path(r"D:\lucky-koi")
GAME = Path(r"D:\MementoMori")
UNPACKED = Path(r"D:\MementoMori_Unpacked")
LOCAL_LOW = Path(os.environ.get("USERPROFILE", "")) / "AppData/LocalLow/BankOfInnovation/MementoMori-Windows"
LOCAL_MASTER = LOCAL_LOW / "Master"
REMOTE_CATALOG = LOCAL_LOW / "com.unity.addressables/748408189.json"
CDN_ROOT = "https://cdn-mememori.akamaized.net/asset/MementoMori/Win64/"

DEST = ROOT / "public/assets/memento/memory"
CHAPTERS = DEST / "chapters"
VOICES = DEST / "voice"
STORIES = DEST / "stories"
CACHE = ROOT / ".cache/mem"
TMP = ROOT / ".cache/mem-tmp"
FFMPEG = Path(
    r"D:\Shiroha-Portable-1.3.6\tts\Shiroha\runtime-data\v1\runtime\bin\ffmpeg.exe"
)
FORCE = os.environ.get("ANEMONE_FORCE") == "1"
DOWNLOAD_WORKERS = int(os.environ.get("ANEMONE_DOWNLOAD_WORKERS", "10"))

CHAR_RE = re.compile(r"/Voice/JP/Character/(CHR_\d{6})/Memory/MEM_(\d{6})/MV_JP_(\d{6})_(\d{2})_(\d{3})\.ogg$")
SCENARIO_RE = re.compile(r"/Scenario/Memory/MEM_(\d{6})/MEM_(\d{6})_(\d{2})_JP(?:\.asset)?$")
TEXT_RE = re.compile(r"/Scenario/Memory/MEM_(\d{6})/MEM_(\d{6})_(\d{2})_(JP|CN)_TEXT(?:\.csv)?$")
MISSING_NAMES = {
    "CHR_000154": "待确认",
    "CHR_000155": "待确认",
    "CHR_000156": "待确认",
    "CHR_000157": "待确认",
}

_print_lock = threading.Lock()
_t0 = time.time()


def log(message: str) -> None:
    with _print_lock:
        print(f"[{time.time() - _t0:7.1f}s] {message}", flush=True)


def read_master(name: str):
    path = LOCAL_MASTER / name
    return msgpack.unpackb(path.read_bytes(), raw=False)


def load_text_resources() -> dict[str, str]:
    rows = read_master("TextResourceZhCnMB")
    return {
        row.get("StringKey"): row.get("Text")
        for row in rows
        if row.get("StringKey") and row.get("Text")
    }


def clean_markup(text: str) -> str:
    if not text:
        return ""
    value = text.replace("\ufeff", "")
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"</?(?:i|b|u|color|size|ruby|rt|rb)[^>]*>", "", value, flags=re.I)
    value = value.replace("\r", "")
    lines = [line.strip() for line in value.split("\n")]
    return "\n".join(lines).strip()


def safe_json(value) -> str:
    return json.dumps(value, ensure_ascii=False, indent=1)


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".part")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def write_json(path: Path, value) -> None:
    atomic_write(path, safe_json(value).encode("utf-8"))


def read_csv_text(raw: bytes) -> dict[str, str]:
    text = raw.decode("utf-8-sig", errors="replace")
    rows = csv.reader(io.StringIO(text))
    output: dict[str, str] = {}
    for row in rows:
        if len(row) < 3:
            continue
        ignore, key, message = row[0].strip(), row[1].strip(), row[2]
        if ignore.upper() == "Y" or not key:
            continue
        output[key] = message
    return output


class Catalog:
    def __init__(self) -> None:
        log("解析 Addressables catalog（约 75 MB）…")
        self.data = parse_json(REMOTE_CATALOG.read_text(encoding="utf-8"))
        self.locations = list(self.data.iter_locations())
        self.by_key: dict[str, object] = {}
        self.by_internal: dict[str, object] = {}
        for loc in self.locations:
            self.by_key[loc.primary_key] = loc
            self.by_internal[loc.internal_id] = loc
        log(f"catalog 就绪：{len(self.locations):,} 个资源")

    def locate(self, key: str):
        return self.data.locate(key)

    def bundle_names(self, loc) -> list[str]:
        if not loc or not loc.dependency_key:
            return []
        resources = self.data.resources.get(loc.dependency_key)
        if not resources:
            return []
        names = []
        for res in resources:
            name = str(res.primary_key or "")
            if name.endswith(".bundle"):
                names.append(name)
        return names


CATALOG: Catalog | None = None


def get_catalog() -> Catalog:
    global CATALOG
    if CATALOG is None:
        CATALOG = Catalog()
    return CATALOG


def cdn_url(bundle: str) -> str:
    return CDN_ROOT + bundle


def download_bundle(name: str) -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / name
    if target.exists() and target.stat().st_size > 0:
        return target
    url = cdn_url(name)
    last_error = None
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=45) as response:
                data = response.read()
            if not data:
                raise ValueError("empty response")
            atomic_write(target, data)
            return target
        except Exception as exc:  # noqa: BLE001 - retry network
            last_error = exc
            time.sleep(0.4 * (attempt + 1))
    raise RuntimeError(f"下载失败 {name}: {last_error}")


def download_many(names: list[str]) -> dict[str, Path | Exception]:
    unique = sorted(set([name for name in names if name]))
    result: dict[str, Path | Exception] = {}
    if not unique:
        return result
    log(f"下载 {len(unique)} 个 bundle（{DOWNLOAD_WORKERS} 并发）…")
    done = 0
    with ThreadPoolExecutor(max_workers=DOWNLOAD_WORKERS) as pool:
        futures = {pool.submit(download_bundle, name): name for name in unique}
        for future in as_completed(futures):
            name = futures[future]
            try:
                result[name] = future.result()
            except Exception as exc:  # noqa: BLE001
                result[name] = exc
            done += 1
            if done % 50 == 0 or done == len(unique):
                failed = sum(isinstance(value, Exception) for value in result.values())
                log(f"  bundle {done}/{len(unique)}（失败 {failed}）")
    errors = [value for value in result.values() if isinstance(value, Exception)]
    if errors:
        log(f"  网络错误样例：{errors[0]}")
    return result


def read_object(bundle_paths: list[Path], wanted_name: str, wanted_type: str | None = None):
    for path in bundle_paths:
        try:
            env = UnityPy.load(str(path))
            for obj in env.objects:
                if wanted_type and obj.type.name != wanted_type:
                    continue
                try:
                    candidate = obj.read()
                    if getattr(candidate, "m_Name", "") != wanted_name:
                        continue
                    if obj.type.name == "MonoBehaviour":
                        return obj.read_typetree()
                    return candidate
                except Exception:  # noqa: BLE001 - try next object
                    continue
        except Exception:  # noqa: BLE001 - try next bundle
            continue
    return None


def extract_text_asset(bundle_paths: list[Path], wanted_name: str) -> dict[str, str] | None:
    asset = read_object(bundle_paths, wanted_name, "TextAsset")
    if asset is None:
        return None
    raw = asset.m_Script
    if isinstance(raw, str):
        raw = raw.encode("utf-8")
    return read_csv_text(raw)


def extract_scenario(bundle_paths: list[Path], wanted_name: str) -> dict | None:
    return read_object(bundle_paths, wanted_name, "MonoBehaviour")


def parse_scenario(tree: dict) -> dict:
    pages = []
    for chapter in tree.get("Chapters") or []:
        for page in chapter.get("Pages") or []:
            live2d = []
            for entry in page.get("Live2d") or []:
                if not entry.get("IsActive"):
                    continue
                emotions = []
                for emotion in entry.get("Emotions") or []:
                    try:
                        flags = int(emotion.get("EmotionFlags") or 0)
                    except Exception:  # noqa: BLE001
                        flags = 0
                    if flags:
                        emotions.append(
                            {
                                "flags": flags,
                                "blend": float(emotion.get("BlendTime") or 0.2),
                                "lookBlend": float(emotion.get("LookBlendTime") or 0.15),
                            }
                        )
                transform = entry.get("Transform") or {}
                live2d.append(
                    {
                        "view": str(transform.get("Name") or ""),
                        "x": float((transform.get("Position") or {}).get("x", 0) or 0),
                        "y": float((transform.get("Position") or {}).get("y", 0) or 0),
                        "scale": float((transform.get("Scale") or {}).get("x", 100) or 100),
                        "emotions": emotions,
                        "animationType": int(entry.get("AnimationType") or 0),
                        "layer": int(entry.get("Layer") or 100),
                    }
                )
            message = page.get("Message") or {}
            text_keys = []
            if message.get("IsActive") and message.get("Key"):
                text_keys.append(message["Key"])
            for entry in page.get("Text") or []:
                if entry.get("IsActive") and entry.get("Key"):
                    key = entry["Key"]
                    if key not in text_keys:
                        text_keys.append(key)
            bgm = page.get("Bgm") or {}
            se = page.get("Se") or {}
            fade = page.get("Fade") or {}
            voice = page.get("Voice") or {}
            animation = page.get("Animation") or {}
            pages.append(
                {
                    "comment": clean_markup(str(page.get("Comment") or "")),
                    "wait": float(page.get("WaitTime") or 0),
                    "waitTap": bool(page.get("IsWaitTap")),
                    "textKeys": text_keys,
                    "voiceId": int(voice.get("Id") or 0) if voice.get("IsActive") else 0,
                    "live2d": live2d,
                    "bgm": str(bgm.get("Name") or "") if bgm.get("IsActive") else "",
                    "se": str(se.get("Name") or "") if se.get("IsActive") else "",
                    "fade": {
                        "active": bool(fade.get("IsActive")),
                        "type": int(fade.get("Type") or 0),
                        "time": float(fade.get("Time") or 0),
                    },
                    "animationType": int(animation.get("AnimationType") or 0)
                    if animation.get("IsActive")
                    else 0,
                }
            )
    return {
        "characterId": int(tree.get("CharacterId") or 0),
        "episodeId": int(tree.get("EpisodeId") or 0),
        "memoryInOutType": int(tree.get("MemoryInOutType") or 0),
        "bgm": str(tree.get("MemoryInBgm") or ""),
        "pages": pages,
    }


def build_beats(parsed: dict, jp: dict[str, str], cn: dict[str, str], title: str) -> list[dict]:
    beats: list[dict] = []
    last_emotion = 0
    last_view = ""
    for index, page in enumerate(parsed["pages"]):
        page_emotion = last_emotion
        page_view = last_view
        for entry in page["live2d"]:
            for emotion in entry["emotions"]:
                if emotion["flags"]:
                    page_emotion = emotion["flags"]
            if entry["view"]:
                page_view = entry["view"]
        if page_emotion != last_emotion:
            last_emotion = page_emotion
        if page_view:
            last_view = page_view
        if not page["textKeys"]:
            continue
        jp_lines = [clean_markup(jp.get(key, "")) for key in page["textKeys"]]
        cn_lines = [clean_markup(cn.get(key, "")) for key in page["textKeys"]]
        jp_lines = [line for line in jp_lines if line]
        cn_lines = [line for line in cn_lines if line]
        if not jp_lines and not cn_lines:
            continue
        beats.append(
            {
                "index": len(beats),
                "sourcePage": index,
                "text": jp_lines,
                "textCn": cn_lines,
                "wait": max(0.0, page["wait"]),
                "voiceId": page["voiceId"],
                "emotion": last_emotion,
                "view": last_view,
                "bgm": page["bgm"],
                "se": page["se"],
                "fade": page["fade"],
                "title": title,
            }
        )
    return beats


def local_character_roster() -> dict[str, dict]:
    manifest = json.loads((LUCKY / "public/assets/memento/characters.json").read_text(encoding="utf-8"))
    return {entry["id"]: entry for entry in manifest["characters"]}


def story_index() -> dict[str, dict]:
    names = load_text_resources()
    characters = read_master("CharacterMB")
    stories = read_master("CharacterStoryMB")
    char_names: dict[str, str] = {}
    for row in characters:
        character_id = f"CHR_{int(row['Id']):06d}"
        char_names[character_id] = clean_markup(names.get(row.get("NameKey"), character_id)) or character_id
    by_char: dict[str, list[dict]] = defaultdict(list)
    for row in stories:
        cid = f"CHR_{int(row.get('CharacterId', 0)):06d}"
        title = clean_markup(names.get(row.get("TitleKey"), "")) or f"第{int(row.get('EpisodeId', 0))}话"
        story = clean_markup(names.get(row.get("TextKey"), ""))
        if not story:
            continue
        by_char[cid].append(
            {
                "episode": int(row.get("EpisodeId") or 0),
                "title": title,
                "text": story,
            }
        )
    for items in by_char.values():
        items.sort(key=lambda item: item["episode"])
    return {"names": char_names, "stories": by_char}


def collect_memory_index(catalog: Catalog):
    scripts = {}
    texts = defaultdict(dict)
    voices = defaultdict(lambda: defaultdict(dict))
    for loc in catalog.locations:
        internal = loc.internal_id
        m = SCENARIO_RE.search(internal)
        if m:
            cid = f"CHR_{int(m.group(2)):06d}"
            scripts[(cid, int(m.group(3)))] = loc
            continue
        m = TEXT_RE.search(internal)
        if m:
            cid = f"CHR_{int(m.group(2)):06d}"
            texts[(cid, int(m.group(3)))][m.group(4)] = loc
            continue
        m = CHAR_RE.search(internal)
        if m:
            cid = f"CHR_{int(m.group(3)):06d}"
            episode = int(m.group(4))
            line = int(m.group(5))
            voices[cid][episode][line] = loc
    return scripts, texts, voices


def ffmpeg_ogg(wav_path: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".ogg.part.ogg")
    if FFMPEG.exists():
        cmd = [
            str(FFMPEG), "-hide_banner", "-loglevel", "error", "-y",
            "-i", str(wav_path),
            "-c:a", "libvorbis", "-q:a", "4", "-ac", "1", "-ar", "48000",
            str(tmp),
        ]
        proc = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.decode("utf-8", "replace")[-500:])
    else:
        shutil.copy2(wav_path, tmp)
    os.replace(tmp, target)


def download_voice(job: tuple[str, int, int, object]) -> tuple[str, int, int, bool, str]:
    cid, episode, line, loc = job
    target = VOICES / cid / f"{episode:02d}" / f"{line:03d}.ogg"
    if target.exists() and target.stat().st_size > 0 and not FORCE:
        return cid, episode, line, True, ""
    names = get_catalog().bundle_names(loc)
    if not names:
        return cid, episode, line, False, "没有 bundle 映射"
    # Voice clips are single-asset bundles; download them directly so we do
    # not spawn a nested thread pool for every clip.
    good = []
    try:
        for name in names:
            good.append(download_bundle(name))
    except Exception as exc:  # noqa: BLE001
        return cid, episode, line, False, f"bundle 下载失败: {exc}"
    try:
        clip = read_object(good, f"MV_JP_{int(cid[-6:]):06d}_{episode:02d}_{line:03d}", "AudioClip")
        if clip is None:
            # Some bundles expose only one clip; walk all of them.
            for bundle in good:
                env = UnityPy.load(str(bundle))
                clip = next(
                    (obj.read() for obj in env.objects if obj.type.name == "AudioClip"),
                    None,
                )
                if clip is not None:
                    break
        if clip is None:
            return cid, episode, line, False, "AudioClip 不存在"
        samples = clip.samples
        if not samples:
            return cid, episode, line, False, "无采样"
        sample_name, sample_data = next(iter(samples.items()))
        TMP.mkdir(parents=True, exist_ok=True)
        wav = TMP / f"{cid}_{episode:02d}_{line:03d}.wav"
        wav.write_bytes(sample_data)
        ffmpeg_ogg(wav, target)
        try:
            wav.unlink()
        except OSError:
            pass
        return cid, episode, line, True, ""
    except Exception as exc:  # noqa: BLE001
        return cid, episode, line, False, str(exc)


def import_local_chr2(scripts, texts, voices) -> None:
    """CHR_000002's current catalog entries are stale; its assets are fully unpacked."""
    cid = "CHR_000002"
    local_root = UNPACKED / "Audio/AddressableConvertAssets/Voice/JP/Character/CHR_000002/Memory"
    text_root = UNPACKED / "Text/AddressableConvertAssets/Scenario/Memory/MEM_000002"
    scenario_root = (
        UNPACKED / "Serialized/AddressableData/MonoBehaviours/AddressableConvertAssets/Scenario/Memory/MEM_000002"
    )
    for episode in range(1, 7):
        voice_dir = local_root / f"MEM_{episode:06d}"
        if voice_dir.is_dir():
            for wav in sorted(voice_dir.glob("*.wav")):
                match = re.search(r"_(\d{2})_(\d{3})\.wav$", wav.name)
                if not match:
                    continue
                line = int(match.group(2))
                target = VOICES / cid / f"{episode:02d}" / f"{line:03d}.ogg"
                if target.exists() and not FORCE:
                    continue
                if FFMPEG.exists():
                    ffmpeg_ogg(wav, target)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(wav, target)
        # Register the local script so build_chapter uses it.
        scenario_path = scenario_root / f"MEM_000002_{episode:02d}_JP.json"
        if scenario_path.exists():
            scripts[(cid, episode)] = ("local-json", scenario_path)
        for lang in ("JP", "CN"):
            csv_path = text_root / f"MEM_000002_{episode:02d}_{lang}_TEXT.csv"
            if csv_path.exists():
                texts[(cid, episode)][lang] = ("local-csv", csv_path)
        if voice_dir.is_dir():
            for wav in sorted(voice_dir.glob("*.wav")):
                match = re.search(r"_(\d{2})_(\d{3})\.wav$", wav.name)
                if match:
                    voices[cid][episode][int(match.group(2))] = ("local-wav", wav)


def build_chapter(cid: str, episode: int, script_ref, text_refs, voices, names, titles) -> dict:
    if isinstance(script_ref, tuple) and script_ref and script_ref[0] == "local-json":
        tree = json.loads(Path(script_ref[1]).read_text(encoding="utf-8"))
    else:
        good = [download_bundle(name) for name in get_catalog().bundle_names(script_ref)]
        tree = extract_scenario(good, f"MEM_{int(cid[-6:]):06d}_{episode:02d}_JP")
        if tree is None:
            raise RuntimeError("ScenarioScript 未找到")
    parsed = parse_scenario(tree)
    jp: dict[str, str] = {}
    cn: dict[str, str] = {}
    for lang, ref in text_refs.items():
        if isinstance(ref, tuple) and ref and ref[0] == "local-csv":
            parsed_csv = read_csv_text(Path(ref[1]).read_bytes())
        else:
            good = [download_bundle(name) for name in get_catalog().bundle_names(ref)]
            asset_name = f"MEM_{int(cid[-6:]):06d}_{episode:02d}_{lang}_TEXT"
            parsed_csv = extract_text_asset(good, asset_name) or {}
        if lang == "JP":
            jp = parsed_csv
        elif lang == "CN":
            cn = parsed_csv
    title = titles.get(episode) or f"第{episode}话"
    beats = build_beats(parsed, jp, cn, title)
    voice_entries = voices.get(cid, {}).get(episode, {})
    for beat in beats:
        voice_id = beat.get("voiceId") or 0
        if voice_id and voice_id in voice_entries:
            beat["voice"] = f"./voice/{cid}/{episode:02d}/{voice_id:03d}.ogg"
        else:
            beat["voice"] = ""
    return attach_timeline({
        "characterId": cid,
        "name": names.get(cid, cid),
        "episode": episode,
        "title": title,
        "source": f"MEM_{int(cid[-6:]):06d}_{episode:02d}",
        "beats": beats,
        "voiceCount": len(voice_entries),
        "pageCount": len(parsed.get("pages") or []),
        "bgm": parsed.get("bgm", ""),
    }, tree)


def main() -> int:
    for directory in (DEST, CHAPTERS, VOICES, STORIES, CACHE, TMP):
        directory.mkdir(parents=True, exist_ok=True)
    _t0 = time.time()
    log("读取 Master DB / 角色名单 …")
    names = story_index()
    local_roster = local_character_roster()
    game_names = names["names"]
    stories = names["stories"]
    local_ids = set(local_roster)

    catalog = get_catalog()
    scripts, texts, voices = collect_memory_index(catalog)
    import_local_chr2(scripts, texts, voices)

    only_char = os.environ.get("ANEMONE_ONLY_CHAR", "").strip()
    if only_char:
        scripts = {key: value for key, value in scripts.items() if key[0] == only_char}
        texts = {key: value for key, value in texts.items() if key[0] == only_char}
        voices = {key: value for key, value in voices.items() if key == only_char}
        log(f"测试模式：只处理 {only_char}")

    # Character roster from catalog memory data and master records.
    memory_ids = sorted(
        set(voices) | {cid for cid, _ep in scripts} | set(local_ids)
    )
    for cid, items in stories.items():
        if cid not in memory_ids:
            memory_ids.append(cid)
    memory_ids = sorted(set(memory_ids))
    log(
        f"回忆索引：{len(memory_ids)} 位角色 / {len(scripts)} 个脚本 / "
        f"{len(voices)} 位有语音索引"
    )

    # Download scripts + text first, then build chapter JSON.
    script_jobs = []
    for (cid, episode), ref in sorted(scripts.items()):
        if cid not in local_ids and not local_roster.get(cid):
            # Still import unreleased characters, but their model is absent.
            pass
        if not isinstance(ref, tuple):
            for name in catalog.bundle_names(ref):
                script_jobs.append(name)
    text_jobs = []
    for key, refs in texts.items():
        for ref in refs.values():
            if not isinstance(ref, tuple):
                for name in catalog.bundle_names(ref):
                    text_jobs.append(name)
    download_many(script_jobs + text_jobs)

    episodes_by_char: dict[str, list[int]] = defaultdict(list)
    for cid, episode in scripts:
        episodes_by_char[cid].append(episode)
    for cid, eps in voices.items():
        episodes_by_char[cid].extend(eps.keys())
    for cid in episodes_by_char:
        episodes_by_char[cid] = sorted(set(episodes_by_char[cid]))

    chapter_errors = []
    total_chapters = sum(len(eps) for eps in episodes_by_char.values())
    built = 0
    for cid in sorted(episodes_by_char):
        titles = {item["episode"]: item["title"] for item in stories.get(cid, [])}
        for episode in episodes_by_char[cid]:
            target = CHAPTERS / cid / f"{episode:02d}.json"
            if target.exists() and not FORCE:
                built += 1
                continue
            script_ref = scripts.get((cid, episode))
            text_refs = texts.get((cid, episode), {})
            if not script_ref:
                chapter_errors.append((cid, episode, "缺少脚本"))
                continue
            try:
                chapter = build_chapter(cid, episode, script_ref, text_refs, voices, game_names, titles)
                write_json(target, chapter)
                built += 1
            except Exception as exc:  # noqa: BLE001
                chapter_errors.append((cid, episode, repr(exc)))
            if built % 20 == 0 or built == total_chapters:
                log(f"  章节 {built}/{total_chapters}（错误 {len(chapter_errors)}）")
    log(f"章节构建完成：{built}/{total_chapters}，错误 {len(chapter_errors)}")

    # Voice download. Voice lines are indexed from catalog + CHR2 local.
    voice_jobs = []
    for cid, eps in voices.items():
        for episode, lines in eps.items():
            for line, loc in lines.items():
                target = VOICES / cid / f"{episode:02d}" / f"{line:03d}.ogg"
                if target.exists() and target.stat().st_size > 0 and not FORCE:
                    continue
                voice_jobs.append((cid, episode, line, loc))
    log(f"需要下载/转码的语音：{len(voice_jobs):,}")
    voice_errors = []
    done = 0
    with ThreadPoolExecutor(max_workers=DOWNLOAD_WORKERS) as pool:
        futures = {pool.submit(download_voice, job): job for job in voice_jobs}
        for future in as_completed(futures):
            try:
                cid, episode, line, ok, error = future.result()
            except Exception as exc:  # noqa: BLE001
                cid, episode, line, ok, error = (*futures[future][:3], False, repr(exc))
            if not ok:
                voice_errors.append((cid, episode, line, error))
            done += 1
            if done % 100 == 0 or done == len(voice_jobs):
                log(f"  语音 {done}/{len(voice_jobs):,}（失败 {len(voice_errors)}）")

    # Copy local CHR2 voice files that were already present but not indexed.
    local_voice_root = UNPACKED / "Audio/AddressableConvertAssets/Voice/JP/Character/CHR_000002/Memory"
    if local_voice_root.is_dir():
        for wav in local_voice_root.rglob("*.wav"):
            match = re.search(r"MEM_(\d{6})/MV_JP_000002_(\d{2})_(\d{3})\.wav$", str(wav).replace("\\", "/"))
            if not match:
                continue
            episode, line = int(match.group(2)), int(match.group(3))
            target = VOICES / "CHR_000002" / f"{episode:02d}" / f"{line:03d}.ogg"
            if target.exists() and not FORCE:
                continue
            try:
                ffmpeg_ogg(wav, target)
            except Exception as exc:  # noqa: BLE001
                log(f"  CHR2 local voice 转码失败 {wav.name}: {exc}")

    # Write story archive.
    for cid, items in stories.items():
        write_json(STORIES / f"{cid}.json", {
            "characterId": cid,
            "name": game_names.get(cid, cid),
            "chapters": items,
        })

    # Manifest.
    roster = []
    for cid in memory_ids:
        char = local_roster.get(cid)
        eps = episodes_by_char.get(cid, [])
        available_voice = 0
        for episode in eps:
            available_voice += len(list((VOICES / cid / f"{episode:02d}").glob("*.ogg")))
        roster.append(
            {
                "id": cid,
                "number": int(cid[-6:]),
                "name": (char or {}).get("name") or game_names.get(cid, cid),
                "hasModel": bool(char),
                "thumb": (char or {}).get("thumb", ""),
                "model": (char or {}).get("model", ""),
                "layout": (char or {}).get("layout"),
                "motionProfile": (char or {}).get("motionProfile"),
                "episodes": eps,
                "voiceCount": available_voice,
                "storyChapters": len(stories.get(cid, [])),
            }
        )
    for cid, char in local_roster.items():
        if cid not in memory_ids:
            roster.append(
                {
                    "id": cid,
                    "number": int(cid[-6:]),
                    "name": char.get("name", cid),
                    "hasModel": True,
                    "thumb": char.get("thumb", ""),
                    "model": char.get("model", ""),
                    "layout": char.get("layout"),
                    "motionProfile": char.get("motionProfile"),
                    "episodes": [],
                    "voiceCount": 0,
                    "storyChapters": len(stories.get(cid, [])),
                }
            )
    roster.sort(key=lambda item: item["number"])
    manifest = {
        "schema": 1,
        "title": "Anemone Echo · Memory Archive",
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": str(UNPACKED),
        "languages": ["jp", "cn"],
        "voiceLanguage": "jp",
        "totalCharacters": len(roster),
        "totalChapters": sum(len(item["episodes"]) for item in roster),
        "totalVoices": sum(item["voiceCount"] for item in roster),
        "characters": roster,
    }
    write_json(DEST / "manifest.json", manifest)

    # Roster audit: compare lucky-koi's Memento roster with the game master.
    game_master_ids = sorted(game_names.keys())
    local_ids = set(local_roster)
    missing = []
    for cid in game_master_ids:
        if cid not in local_ids:
            missing.append(
                {
                    "id": cid,
                    "number": int(cid[-6:]),
                    "name": game_names.get(cid, cid),
                    "reason": "游戏母库已登记；D:\\MementoMori_Unpacked 与 lucky-koi 均无 Live2D/贴图",
                    "inMemory": cid in memory_ids,
                    "episodes": len(episodes_by_char.get(cid, [])),
                }
            )
    # Check local assets against the game's unpacked material index.
    unpacked_models = set()
    for moc in UNPACKED.rglob("*.moc3"):
        match = re.search(r"(CHR_\d{6})", str(moc))
        if match:
            unpacked_models.add(match.group(1))
    local_without_unpacked = sorted(local_ids - unpacked_models)
    audit = {
        "schema": 1,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "paths": {
            "game": str(GAME),
            "unpacked": str(UNPACKED),
            "luckykoi": str(LUCKY),
        },
        "luckykoi": {
            "characters": len(local_ids),
            "withModels": len(local_ids),
        },
        "game": {
            "masterCharacters": len(game_master_ids),
            "unpackedMoc3Characters": len(unpacked_models),
            "memoryCharacters": len(memory_ids),
            "chapters": total_chapters,
            "voices": manifest["totalVoices"],
        },
        "missing": missing,
        "localWithoutUnpacked": local_without_unpacked,
        "memory": {
            "characters": len(memory_ids),
            "chapters": manifest["totalChapters"],
            "voices": manifest["totalVoices"],
            "importErrors": {
                "chapters": len(chapter_errors),
                "voices": len(voice_errors),
            },
        },
        "chapterErrors": chapter_errors[:50],
        "voiceErrors": voice_errors[:50],
    }
    write_json(DEST / "audit.json", audit)

    # Keep the original SFX set tidy and copy the game's Memory BGM once.
    bgm_source = UNPACKED / "Audio/AddressableLocalAssets/Sound/BGM/BGM_025.wav"
    bgm_dest = DEST / "bgm-memory.ogg"
    if bgm_source.exists() and (not bgm_dest.exists() or FORCE):
        try:
            ffmpeg_ogg(bgm_source, bgm_dest)
            log("Memory BGM 已转码")
        except Exception as exc:  # noqa: BLE001
            log(f"Memory BGM 转码失败：{exc}")

    log(
        "完成："
        f"{manifest['totalCharacters']} 位角色 / {manifest['totalChapters']} 章 / "
        f"{manifest['totalVoices']} 条语音；缺失角色 {len(missing)}；"
        f"章节错误 {len(chapter_errors)}，语音错误 {len(voice_errors)}"
    )
    if voice_errors:
        log(f"语音错误样例：{voice_errors[:5]}")
    if chapter_errors:
        log(f"章节错误样例：{chapter_errors[:5]}")
    # Avoid leaving multi-hundred-MB temp bundles behind.
    if not voice_jobs and not chapter_errors and CACHE.exists():
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
