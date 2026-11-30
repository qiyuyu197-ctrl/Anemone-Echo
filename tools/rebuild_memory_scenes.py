#!/usr/bin/env python3
"""
Rebuild Memory theatre scene timelines from the game's own ScenarioScript data.

The original import captured dialogue beats only. MementoMori's memory pages
also author BGM/SE cues, fade types, Live2D shot transforms and visual effects,
per-line text layout and MEMprefab_kariya particle cues. This tool fetches the
JP scenario and CN/JP layout bundles, merges a compact v3 timeline into the
existing chapter files, and leaves the beats / voice / text untouched.

Usage:
  py tools/rebuild_memory_scenes.py
  py tools/rebuild_memory_scenes.py --only CHR_000001
  py tools/rebuild_memory_scenes.py --only CHR_000001:1
  py tools/rebuild_memory_scenes.py --force
"""
from __future__ import annotations

import argparse
import json
import os
import re
import threading
import time
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import UnityPy
from addressablestools import parse_json

ROOT = Path(r"D:\Anemone-Echo")
LOW = Path(os.environ.get("USERPROFILE", "")) / "AppData/LocalLow/BankOfInnovation/MementoMori-Windows"
CATALOG_PATH = LOW / "com.unity.addressables/748408189.json"
CDN_ROOT = "https://cdn-mememori.akamaized.net/asset/MementoMori/Win64/"
CHAPTERS = ROOT / "public/assets/memento/memory/chapters"
CACHE = ROOT / ".cache/mem-scenes"
COMMON_PATH = Path(
    r"D:\MementoMori_Unpacked\Serialized\AddressableData\MonoBehaviours"
    r"\AddressableLocalAssets\Scenario\Common\ScenarioCommonDataHolder.json"
)
FORCE = False
WORKERS = int(os.environ.get("ANEMONE_SCENE_WORKERS", "8"))
SCENE_VERSION = 3
_log_lock = threading.Lock()
_t0 = time.time()
STATS: Counter = Counter()
ERRORS: list[tuple[str, str]] = []
CATALOG = None
_catalog_lock = threading.Lock()
COMMON: dict = {}


def log(message: str) -> None:
    with _log_lock:
        print(f"[{time.time() - _t0:7.1f}s] {message}", flush=True)


def number(value, default=0.0) -> float:
    try:
        return round(float(value), 4)
    except (TypeError, ValueError):
        return default


def point(value) -> list[float]:
    value = value or {}
    return [number(value.get("x")), number(value.get("y"))]


def color(value) -> list[float] | None:
    if not isinstance(value, dict):
        return None
    return [number(value.get(channel)) for channel in ("r", "g", "b", "a")]


class Catalog:
    def __init__(self) -> None:
        log("parsing addressables catalog (75 MB) ...")
        self.data = parse_json(CATALOG_PATH.read_text(encoding="utf-8"))
        log(f"catalog ready: {len(self.data.resources):,} resource keys")

    def bundle_names(self, key: str) -> list[str]:
        locations = self.data.locate(key)
        if not locations:
            return []
        names: list[str] = []
        for loc in locations:
            resources = self.data.resources.get(loc.dependency_key) if loc.dependency_key is not None else None
            for resource in resources or []:
                name = str(getattr(resource, "primary_key", "") or "")
                if name.endswith(".bundle"):
                    names.append(name)
        return list(dict.fromkeys(names))


def catalog() -> Catalog:
    global CATALOG
    if CATALOG is None:
        with _catalog_lock:
            if CATALOG is None:
                CATALOG = Catalog()
    return CATALOG


def download_bundle(name: str) -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / name
    if target.exists() and target.stat().st_size > 0:
        return target
    url = CDN_ROOT + name
    last_error = None
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=45) as response:
                data = response.read()
            if not data:
                raise ValueError("empty response")
            tmp = target.with_suffix(".part")
            tmp.write_bytes(data)
            os.replace(tmp, target)
            return target
        except Exception as exc:  # noqa: BLE001
            last_error = exc
            time.sleep(0.35 * (attempt + 1))
    raise RuntimeError(f"download failed {name}: {last_error}")


def ensure_bundles(key: str) -> list[Path]:
    return [download_bundle(name) for name in catalog().bundle_names(key)]


def read_object(bundles: list[Path], name: str):
    for bundle in bundles:
        try:
            env = UnityPy.load(str(bundle))
        except Exception:
            continue
        for obj in env.objects:
            if obj.type.name != "MonoBehaviour":
                continue
            try:
                tree = obj.read_typetree()
            except Exception:
                continue
            if tree.get("m_Name") == name:
                return tree
    return None


def load_common() -> dict:
    if not COMMON_PATH.exists():
        return {"bgm": {}, "se": {}, "slots": {}, "prefabs": {}, "parts": {}}
    tree = json.loads(COMMON_PATH.read_text(encoding="utf-8"))
    bgm: dict[str, dict] = {}
    for row in tree.get("_bgmList") or []:
        if row.get("Name"):
            bgm[row["Name"]] = {
                "type": int(row.get("BgmType") or 0),
                "characterId": int(row.get("CharacterId") or 0),
            }
    se: dict[str, str] = {}
    for row in tree.get("_seList") or []:
        if row.get("Name"):
            se[row["Name"]] = str(row.get("Path") or "")
    slots: dict[str, dict] = {}
    for row in tree.get("_transformTextList") or []:
        if row.get("Name"):
            slots[row["Name"].strip()] = {
                "position": point(row.get("Position")),
                "scale": point(row.get("Scale")),
            }
    prefabs: dict[str, dict] = {}
    for row in tree.get("_prefabList") or []:
        if row.get("Name"):
            prefabs[row["Name"]] = {
                "path": row.get("Path") or "",
                "animations": list(row.get("AnimationNames") or []),
            }
    parts: dict[str, list[str]] = {}
    for row in tree.get("_live2dPartsList") or []:
        if row.get("Name"):
            parts[row["Name"]] = [
                str(part.get("Name") or "")
                for part in row.get("PartsDatas") or []
                if part.get("IsOff")
            ]
    return {"bgm": bgm, "se": se, "slots": slots, "prefabs": prefabs, "parts": parts}


def write_audio_map() -> None:
    bgm: dict[str, dict] = {}
    for name, entry in COMMON["bgm"].items():
        ref = bgm_ref(name)
        if ref.get("src"):
            bgm[name] = ref
    se: dict[str, dict] = {}
    for name, path in COMMON["se"].items():
        ref = se_ref(name)
        if name == "MemoryInSe":
            ref["src"] = ""  # the SE/Scenario/se clip is not in the unpacked catalog
        se[name] = ref
    target = ROOT / "public/assets/memento/memory/audio-map.json"
    target.write_text(json.dumps({"version": 1, "bgm": bgm, "se": se}, ensure_ascii=False, indent=1), encoding="utf-8")
    log(f"audio map -> {target}")


def bgm_ref(name: str) -> dict:
    entry = COMMON["bgm"].get(name)
    if not entry:
        return {"name": name}
    bgm_type = entry["type"]
    if bgm_type == 9002 and entry["characterId"]:
        lang = "en" if name.endswith("_US") else "ja"
        return {
            "name": name,
            "type": "song",
            "characterId": entry["characterId"],
            "src": f"/assets/memento/songs/{lang}/CHR_{entry['characterId']:06d}.ogg",
        }
    if 0 < bgm_type < 1000:
        return {
            "name": name,
            "type": "bgm",
            "bgmType": bgm_type,
            "src": f"/assets/memento/memory/bgm/BGM_{bgm_type:03d}.ogg",
        }
    return {"name": name, "type": "bgm", "bgmType": bgm_type}


def se_ref(name: str) -> dict:
    path = COMMON["se"].get(name, "")
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    if name == "MemoryInSe":
        src = "/assets/memento/memory/sfx/memory-in.ogg"
    elif name == "Jingle_Heartbeat":
        src = "/assets/memento/memory/sfx/heartbeat.ogg"
    else:
        src = f"/assets/memento/memory/sfx/{slug}.ogg" if slug else ""
    return {"name": name, "path": path, "src": src}


def effect_payload(effect: dict | None) -> dict | None:
    if not effect:
        return None
    return {
        "type": int(effect.get("Type") or 0),
        "time": number(effect.get("Time")),
        "start": number(effect.get("StartWait")),
        "wait": number(effect.get("Wait")),
        "after": color(effect.get("AfterColor")),
    }


def transform_payload(transform: dict | None) -> dict | None:
    transform = transform or {}
    shot: dict = {}
    if transform.get("IsActivePosition") or transform.get("IsActiveMove"):
        shot["position"] = point(transform.get("Position"))
    if transform.get("IsActiveRotation"):
        shot["rotation"] = number((transform.get("Rotation") or {}).get("z"))
    if transform.get("IsActiveScale") or transform.get("IsScaleAnimation"):
        shot["zoom"] = round(number((transform.get("Scale") or {}).get("x", 100), 100) / 100, 4)
    if transform.get("IsActiveMove"):
        move = transform.get("Move") or {}
        shot["move"] = {
            "start": number(move.get("WaitTime")),
            "time": number(move.get("Time")),
            "offset": point(move.get("Position")),
        }
    if transform.get("IsScaleAnimation"):
        shot["scaleTo"] = {
            "start": number(transform.get("ScaleWaitTime")),
            "time": number(transform.get("ScaleTime")),
            "zoom": round(number((transform.get("ScaleAnimation") or {}).get("x", 100), 100) / 100, 4),
        }
    if transform.get("Name"):
        shot["name"] = str(transform.get("Name") or "").strip()
    if transform.get("ShakeName"):
        shot["shake"] = str(transform.get("ShakeName"))
    return shot or None


def caption_payload(slot, text: dict, line: int) -> dict:
    effect = text.get("Effect") or {}
    background = text.get("Background") or {}
    return {
        "slot": slot,
        "line": line,
        "key": str(text.get("Key") or ""),
        "effect": {
            "type": int(effect.get("Type") or 0),
            "time": number(effect.get("Time")),
            "start": number(effect.get("StartWait")),
            "wait": number(effect.get("Wait")),
            "after": color(effect.get("AfterColor")),
        },
        "colorType": int(text.get("TextColorType") or 0),
        "bold": bool(text.get("IsBold")),
        "outline": {
            "active": bool(text.get("IsActiveOutline")),
            "enabled": bool(text.get("IsEnableOutline")),
            "color": color(text.get("OutlineColor")),
        },
        "background": {
            "active": bool(background.get("IsActive")),
            "color": color(background.get("Color")),
            "offset": number(background.get("FadeTimeOffset")),
        },
        "off": bool(text.get("IsOff")),
    }


def actor_payload(entry: dict) -> dict | None:
    if not entry.get("IsActive"):
        return None
    transform = entry.get("Transform") or {}
    emotions = []
    for emotion in entry.get("Emotions") or []:
        if emotion.get("IsBlinkOnly"):
            continue
        emotions.append({
            "flags": int(emotion.get("EmotionFlags") or 0),
            "start": number(emotion.get("StartTime")),
            "blend": number(emotion.get("BlendTime")),
            "look": number(emotion.get("LookBlendTime")),
        })
    payload = {
        "shot": transform_payload(transform),
        "animation": int(entry.get("AnimationType") or 0) if entry.get("IsActiveAnimation") else 0,
        "emotions": emotions,
        "visible": not bool(entry.get("IsOff")),
        "colorActive": bool(entry.get("IsActiveColor")),
        "color": color(entry.get("Color")),
        "layerActive": bool(entry.get("IsActiveLayer")),
        "layer": int(entry.get("Layer") or 0),
        "whiteOut": {
            "active": bool(entry.get("IsActiveWhiteOut")),
            "ratio": number(entry.get("WhiteOutRatio")),
        },
        "effect": effect_payload(entry.get("Effect")) if entry.get("IsActiveEffect") else None,
        "parts": str(entry.get("PartsName") or ""),
        "live2dEffect": int(entry.get("Live2DEffectType") or 0),
        "alphaMask": {
            "type": int(entry.get("AlphaMaskType") or 0),
            "scale": number(entry.get("AlphaMaskScale")),
            "x": number(entry.get("AlphaMaskPositionX")),
        },
        "lipSync": bool(entry.get("IsLipSync")),
    }
    if entry.get("IsOff"):
        payload["off"] = True
    if payload["parts"] and payload["parts"] in COMMON["parts"]:
        payload["partsOff"] = COMMON["parts"][payload["parts"]]
    return payload


def prefab_payload(entry: dict) -> dict | None:
    if not entry.get("IsActive"):
        return None
    payload = {
        "name": str(entry.get("Name") or ""),
        "animation": str(entry.get("Animation") or ""),
        "off": bool(entry.get("IsOff")),
        "transform": transform_payload(entry.get("Transform")),
    }
    info = COMMON["prefabs"].get(payload["name"])
    if info:
        payload["path"] = info["path"]
    return payload


def page_payload(page: dict) -> dict:
    voice = page.get("Voice") or {}
    bgm = page.get("Bgm") or {}
    se = page.get("Se") or {}
    fade = page.get("Fade") or {}
    animation = page.get("Animation") or {}
    camera = page.get("Camera") or {}

    captions = []
    seen: set[str] = set()
    line = 0
    for slot, text in [("message", page.get("Message") or {}), *enumerate(page.get("Text") or [])]:
        if text.get("IsOff"):
            captions.append({"slot": slot, "off": True})
            continue
        key = str(text.get("Key") or "")
        if not text.get("IsActive") or not key or key in seen:
            continue
        seen.add(key)
        captions.append(caption_payload(slot, text, line))
        line += 1

    actors = [payload for payload in (actor_payload(entry) for entry in page.get("Live2d") or []) if payload]
    prefabs = [payload for payload in (prefab_payload(entry) for entry in page.get("Prefab") or []) if payload]

    payload: dict = {
        "wait": number(page.get("WaitTime")),
        "waitTap": bool(page.get("IsWaitTap")),
        "voiceId": int(voice.get("Id") or 0) if voice.get("IsActive") else 0,
        "captions": captions,
    }
    if actors:
        payload["actors"] = actors
    if prefabs:
        payload["prefabs"] = prefabs
    if bgm.get("IsActive"):
        payload["bgm"] = {
            **bgm_ref(str(bgm.get("Name") or "")),
            "start": number(bgm.get("StartTime")),
            "stop": bool(bgm.get("IsStop")),
            "from": number(bgm.get("VolumeStartRatio"), -1),
            "to": number(bgm.get("VolumeEndRatio"), -1),
            "delay": number(bgm.get("VolumeFadeWaitTime")),
            "time": number(bgm.get("VolumeFadeTime")),
        }
    if se.get("IsActive") and se.get("Name"):
        payload["se"] = {
            **se_ref(str(se.get("Name") or "")),
            "volume": number(se.get("VolumeStartRatio"), 1),
        }
    if fade.get("IsActive"):
        payload["fade"] = {
            "type": int(fade.get("Type") or 0),
            "time": number(fade.get("Time")),
            "inMessage": bool(fade.get("InMessage")),
        }
    if animation.get("IsActive") and animation.get("AnimationType"):
        payload["animation"] = {
            "type": int(animation.get("AnimationType") or 0),
            "start": number(animation.get("StartTime")),
            "blend": number(animation.get("BlendTime")),
            "wait": bool(animation.get("IsWait")),
        }
    if camera.get("IsActive"):
        payload["camera"] = transform_payload(camera.get("Transform"))
    shake = page.get("Shake") or {}
    if shake.get("IsActive"):
        payload["shake"] = {
            "name": str(shake.get("Name") or ""),
            "start": number(shake.get("StartTime")),
            "time": number(shake.get("Time")),
        }
    return payload


def compact_layout(tree: dict | None) -> dict:
    layout: dict[str, dict] = {}
    for row in (tree or {}).get("_datas") or []:
        key = str(row.get("TextKey") or "").strip()
        if not key:
            continue
        transform = row.get("Transform") or {}
        layout[key] = {
            "slot": str(transform.get("Name") or "").strip(),
            "position": point(transform.get("Position")),
            "size": number(row.get("Size")),
            "align": int(row.get("Alignment") or 0),
            "adjust": int(row.get("TextAdjustmentType") or 0),
        }
    return layout


def chapter_source(chapter: dict) -> tuple[str, int] | None:
    match = re.search(r"MEM_(\d{6})_(\d{2})", str(chapter.get("source") or ""))
    if match:
        return f"CHR_{int(match.group(1)):06d}", int(match.group(2))
    character = str(chapter.get("characterId") or "")
    episode = int(chapter.get("episode") or 0)
    if character and episode:
        return character, episode
    return None


def process_chapter(path: Path) -> None:
    chapter = json.loads(path.read_text(encoding="utf-8"))
    if not FORCE and int(((chapter.get("timeline") or {}).get("version")) or 0) >= SCENE_VERSION:
        STATS["skipped"] += 1
        return
    source = chapter_source(chapter)
    if not source:
        raise RuntimeError("unknown chapter source")
    character, episode = source
    mem = int(character[-6:])
    stem = f"MEM_{mem:06d}_{episode:02d}"
    folder = stem[:-3]
    script_name = f"{stem}_JP"
    script_key = f"Scenario/Memory/{folder}/{script_name}"
    layout_keys = {
        "cn": f"Scenario/Memory/{folder}/{stem}_CN_TEXT_LAYOUT",
        "jp": f"Scenario/Memory/{folder}/{stem}_JP_TEXT_LAYOUT",
    }

    script = read_object(ensure_bundles(script_key), script_name)
    if not script or not script.get("Chapters"):
        fallback = Path(
            r"D:\MementoMori_Unpacked\Serialized\AddressableData\MonoBehaviours"
            rf"\AddressableConvertAssets\Scenario\Memory\{folder}\{script_name}.json"
        )
        if fallback.exists():
            script = json.loads(fallback.read_text(encoding="utf-8"))
    if not script or not script.get("Chapters"):
        raise RuntimeError("ScenarioScript not found")

    layout_cn = compact_layout(read_object(ensure_bundles(layout_keys["cn"]), f"{stem}_CN_TEXT_LAYOUT"))
    layout_jp = compact_layout(read_object(ensure_bundles(layout_keys["jp"]), f"{stem}_JP_TEXT_LAYOUT"))

    pages = []
    for chapter_block in script.get("Chapters") or []:
        for page in chapter_block.get("Pages") or []:
            pages.append(page_payload(page))

    old_pages = int(chapter.get("pageCount") or 0)
    if old_pages and old_pages != len(pages):
        raise RuntimeError(f"page count mismatch: chapter={old_pages} script={len(pages)}")
    for beat in chapter.get("beats") or []:
        index = int(beat.get("sourcePage") or 0)
        if not 0 <= index < len(pages):
            raise RuntimeError(f"beat sourcePage out of range: {index}")

    chapter["timeline"] = {
        "version": SCENE_VERSION,
        "entry": int(script.get("MemoryInOutType") or 0),
        "bgm": str(script.get("MemoryInBgm") or ""),
        "slots": COMMON["slots"],
        "layout": {"cn": layout_cn, "jp": layout_jp},
        "pages": pages,
    }
    chapter["sceneVersion"] = SCENE_VERSION
    tmp = path.with_suffix(".json.part")
    tmp.write_text(json.dumps(chapter, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def collect_chapters(only: str | None) -> list[Path]:
    if only:
        if ":" in only:
            character, episode = only.split(":", 1)
            return [CHAPTERS / character / f"{int(episode):02d}.json"]
        return sorted((CHAPTERS / only).glob("*.json"))
    return sorted(CHAPTERS.glob("*/*.json"))


def main() -> int:
    global COMMON, FORCE
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", default="")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    FORCE = args.force
    CACHE.mkdir(parents=True, exist_ok=True)
    COMMON = load_common()
    log(f"common data: {len(COMMON['bgm'])} BGM / {len(COMMON['se'])} SE / {len(COMMON['slots'])} text slots")
    write_audio_map()
    paths = collect_chapters(args.only or None)
    log(f"chapters to process: {len(paths)}")
    if not paths:
        return 1
    done = 0
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        futures = {pool.submit(process_chapter, path): path for path in paths}
        for future in as_completed(futures):
            path = futures[future]
            done += 1
            try:
                future.result()
                STATS["ok"] += 1
            except Exception as exc:  # noqa: BLE001
                STATS["error"] += 1
                ERRORS.append((str(path), repr(exc)))
                log(f"  failed {path.parent.name}/{path.name}: {exc!r}")
            if done % 50 == 0 or done == len(paths):
                log(f"  progress {done}/{len(paths)} (ok {STATS['ok']} / skipped {STATS['skipped']} / failed {STATS['error']})")
    log(f"done: ok {STATS['ok']} skipped {STATS['skipped']} failed {STATS['error']}")
    if ERRORS:
        report = ROOT / "public/assets/memento/memory/scene-errors.json"
        report.write_text(json.dumps(
            [{"path": path, "error": message} for path, message in ERRORS[:200]],
            ensure_ascii=False, indent=1,
        ), encoding="utf-8")
        log(f"errors written to {report}")
    return 0 if not ERRORS else 2


if __name__ == "__main__":
    raise SystemExit(main())
