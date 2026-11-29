#!/usr/bin/env python3
"""Extract MementoMori characters that are present in the live 5.2.0 catalog
but missing from the locally unpacked set (currently CHR_000154..157).

What it does
------------
1. Resolves the current Addressables catalog.
2. Downloads each character's Live2D bundle, icon bundle, six Mypage voices and
   the two character-song tracks from the official MementoMori CDN.
3. Uses AssetStudioModCLI to reconstruct the Cubism moc3/motions/physics.
4. Extracts look/blend/basepoint profiles and writes the model3.json wrapper the
   Anemone Echo player expects.
5. Adds the characters to characters.json + personas + songs.json.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, r"D:\Lib\site-packages")
try:
    import msgpack
    import UnityPy
    from PIL import Image
    from addressablestools import parse_json
except Exception as exc:  # pragma: no cover
    raise SystemExit(
        "Missing tooling. Install UnityPy, msgpack, addressablestools and Pillow.\n"
        f"{exc}"
    )

ROOT = Path(r"D:\Anemone-Echo")
PUBLIC = ROOT / "public/assets/memento"
CHAR_ROOT = PUBLIC / "characters"
ART_ROOT = PUBLIC / "art"
PERSONA_ROOT = PUBLIC / "personas"
MANIFEST = PUBLIC / "characters.json"
SONGS = PUBLIC / "songs.json"
SONG_ROOT = PUBLIC / "songs"
CACHE = ROOT / ".cache/missing-characters"
WORK = ROOT / ".cache/missing-work"
CATALOG = Path(os.path.expandvars(r"%USERPROFILE%\AppData\LocalLow\BankOfInnovation\MementoMori-Windows\com.unity.addressables\748408189.json"))
MASTER = Path(os.path.expandvars(r"%USERPROFILE%\AppData\LocalLow\BankOfInnovation\MementoMori-Windows\Master"))
CDN = "https://cdn-mememori.akamaized.net/asset/MementoMori/Win64/"
ASSET_STUDIO = Path(r"D:\Temp\AssetStudioModCLI\AssetStudioModCLI.exe")
FFMPEG = Path(r"D:\Shiroha-Portable-1.3.6\tts\Shiroha\runtime-data\v1\runtime\bin\ffmpeg.exe")
TARGETS = ["CHR_000154", "CHR_000155", "CHR_000156", "CHR_000157"]

# Source animation name -> Anemone Echo motion group + fade in.
MOTIONS = {
    "HomeIdle": ("Loop1", 0.25),
    "Idle": ("Idle", 0.55),
    "IdleAction": ("Idle_Action", 0.7),
    "TalkIn": ("Talk_In", 0.24),
    "TalkLoop": ("Talk_Loop", 0.3),
    "TalkOut": ("Talk_Out", 0.5),
    "MemoryIn": ("Memory_In", 0.5),
    "MemoryLoop": ("Memory_Loop", 0.5),
    "MemoryOut": ("Memory_Out", 0.5),
    "MemoryOutEnd": ("Memory_Out_End", 0.5),
    "FaceSmile": ("Face_Smile", 0.12),
    "FaceGlad": ("Face_Glad", 0.12),
    "FaceSurprise": ("Face_Surprise", 0.12),
    "FaceLookLeft": ("Face_Look_Left", 0.15),
    "FaceLookRight": ("Face_Look_Right", 0.15),
    "FaceAngry": ("Face_Angry", 0.12),
    "FaceBlushing": ("Face_Blushing", 0.12),
    "FaceEyeClose": ("Face_Eye_Close", 0.12),
    "FaceEyeGrin": ("Face_Eye_Grin", 0.12),
    "FaceLookDown": ("Face_Look_Down", 0.15),
    "FaceLookUp": ("Face_Look_Up", 0.15),
    "FaceSad": ("Face_Sad", 0.12),
    "FaceTears": ("Face_Tears", 0.12),
    "FaceTearDrop": ("Face_TearDrop", 0.12),
    "FaceUnique1": ("Face_Unique1", 0.12),
    "FaceUnique2": ("Face_Unique2", 0.12),
    "FaceUnique3": ("Face_Unique3", 0.12),
    "FaceUnloop1": ("Face_Unloop1", 0.12),
    "IdleExpression": ("Idle_Expression", 0.2),
    "Loop2": ("Loop2", 0.25),
    "Loop3": ("Loop3", 0.25),
    "Loop4": ("Loop4", 0.25),
    "MonologueLoop": ("Monologue_Loop", 0.3),
    "Skill": ("Skill", 0.2),
    "EFIdle": ("EF_Idle", 0.2),
    "MemoryLoopSP": ("Memory_Loop_SP", 0.5),
}
HOME_LOOP_TYPES = {"HomeIdle": 0, "Loop2": 1, "Loop3": 2, "Loop4": 3}


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def download(bundle: str) -> Path:
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / bundle
    if target.exists() and target.stat().st_size > 0:
        return target
    url = CDN + bundle
    last = None
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=120) as response:
                data = response.read()
            if not data:
                raise ValueError("empty")
            part = target.with_suffix(".part")
            part.write_bytes(data)
            os.replace(part, target)
            return target
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(0.8 * (attempt + 1))
    raise RuntimeError(f"download failed {bundle}: {last}")


def read_text(key: str, strings: dict[str, str]) -> str:
    value = strings.get(key) or ""
    value = value.replace("\ufeff", "")
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"<[^>]+>", "", value)
    return "\n".join(line.strip() for line in value.replace("\r", "").split("\n")).strip()


def bool_json(value) -> bool:
    return bool(value)


def bundle_for(loc, catalog) -> list[str]:
    resources = catalog.resources.get(loc.dependency_key) if loc and loc.dependency_key else []
    names = []
    for res in resources or []:
        name = str(res.primary_key or "")
        if name.endswith(".bundle"):
            names.append(name)
    return names


def choose_main_bundle(catalog, cid: str) -> str:
    best = None
    for loc in catalog.iter_locations():
        if f"/Characters/{cid}/" not in loc.internal_id:
            continue
        for name in bundle_for(loc, catalog):
            size = loc.data.bundle_size if getattr(loc, "data", None) else 0
            if best is None:
                best = name
    # The dependency bundles are consistent for the whole character; take the
    # largest one (the art/model bundle) rather than the tiny mono-scripts one.
    sizes = []
    for loc in catalog.iter_locations():
        if f"/Characters/{cid}/" not in loc.internal_id:
            continue
        for name in bundle_for(loc, catalog):
            resources = catalog.resources.get(loc.dependency_key) or []
            for res in resources:
                if str(res.primary_key) == name:
                    try:
                        sizes.append((int(res.data.bundle_size or 0), name))
                    except Exception:
                        pass
    if not sizes:
        raise RuntimeError(f"no bundle for {cid}")
    return max(sizes)[1]


def extract_character(cid: str, catalog) -> None:
    main_bundle = choose_main_bundle(catalog, cid)
    log(f"{cid}: main bundle {main_bundle}")
    bundle_path = download(main_bundle)
    export_root = WORK / cid / "live2d"
    if export_root.exists():
        shutil.rmtree(export_root)
    export_root.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(ASSET_STUDIO), str(bundle_path),
        "-m", "live2d",
        "--l2d-motion-mode", "animationClip",
        "--l2d-search-by-filename",
        "--l2d-smooth-motions",
        "-o", str(export_root),
        "--overwrite-existing",
        "--log-level", "error",
    ]
    result = subprocess.run(cmd, cwd=str(ASSET_STUDIO.parent), capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(f"AssetStudio failed: {(result.stderr or result.stdout)[-1200:]}")
    exported = export_root / "Live2DOutput/Assets/AddressableConvertAssets/Characters" / cid / "model"
    if not exported.exists():
        raise RuntimeError(f"AssetStudio export not found: {exported}")
    target = CHAR_ROOT / cid
    target.mkdir(parents=True, exist_ok=True)
    motions_dir = target / "motions"
    if motions_dir.exists():
        shutil.rmtree(motions_dir)
    motions_dir.mkdir()

    shutil.copy2(exported / f"{cid}.moc3", target / f"{cid}.moc3")
    source_texture = exported / "textures/texture_00.png"
    if not source_texture.exists():
        source_texture = next(exported.rglob("texture_00.png"))
    with Image.open(source_texture) as image:
        image.convert("RGBA").save(target / "texture_00.webp", "WEBP", quality=92, method=6)
    source_physics = exported / f"{cid}.physics3.json"
    if not source_physics.exists():
        source_physics = next(exported.glob("*.physics3.json"))
    shutil.copy2(source_physics, target / "physics3.json")

    source_model3 = json.loads((exported / f"{cid}.model3.json").read_text(encoding="utf-8"))
    source_motions = source_model3.get("FileReferences", {}).get("Motions", {})
    motion_groups = {}
    for group, (source_name, fade) in MOTIONS.items():
        candidate = exported / "motions" / f"{source_name}.motion3.json"
        if not candidate.exists():
            continue
        try:
            payload = json.loads(candidate.read_text(encoding="utf-8"))
            if not payload.get("Curves"):
                continue
        except Exception:
            continue
        shutil.copy2(candidate, motions_dir / f"{group}.motion3.json")
        motion_groups[group] = [{"File": f"motions/{group}.motion3.json", "FadeInTime": fade}]
    if "Idle" not in motion_groups:
        raise RuntimeError(f"{cid}: no Idle motion")
    model3 = {
        "Version": 3,
        "Name": cid,
        "FileReferences": {
            "Moc": f"{cid}.moc3",
            "Textures": ["texture_00.webp"],
            "Physics": "physics3.json",
            "Motions": motion_groups,
        },
        "Groups": source_model3.get("Groups") or [
            {"Target": "Parameter", "Name": "EyeBlink", "Ids": ["ParamEyeLOpen", "ParamEyeROpen"]},
            {"Target": "Parameter", "Name": "LipSync", "Ids": ["ParamMouthOpenY"]},
        ],
    }
    (target / "model3.json").write_text(json.dumps(model3, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    # Profiles and icons are read from the same downloaded bundle with UnityPy.
    env = UnityPy.load(str(bundle_path))
    profiles = {}
    for obj in env.objects:
        if obj.type.name != "MonoBehaviour":
            continue
        try:
            tree = obj.read_typetree()
        except Exception:
            continue
        name = str(tree.get("m_Name") or "")
        if name in (f"{cid}_look", f"{cid}_blend", f"{cid}_basepoint", f"{cid}_effect"):
            profiles[name.rsplit("_", 1)[-1]] = tree
            (target / f"{cid}_{name.rsplit('_', 1)[-1]}.json").write_text(json.dumps(tree, ensure_ascii=False, indent=1), encoding="utf-8")
    if "look" not in profiles or "blend" not in profiles:
        raise RuntimeError(f"{cid}: look/blend profiles missing")

    # Icons.
    for suffix, dest_name in (("_00_l", None), ("_00_s", "thumb")):
        icon_key = f"CharacterIcon/{cid}/{cid}{suffix}.png"
        icon_loc = next((l for l in catalog.iter_locations() if l.internal_id.endswith(icon_key)), None)
        if not icon_loc:
            log(f"{cid}: icon {suffix} missing")
            continue
        names = bundle_for(icon_loc, catalog)
        if not names:
            continue
        icon_bundle = download(names[0])
        icon_env = UnityPy.load(str(icon_bundle))
        image = None
        for obj in icon_env.objects:
            if obj.type.name in ("Texture2D", "Sprite"):
                try:
                    candidate = obj.read()
                    if hasattr(candidate, "image") and candidate.image.width > 16:
                        image = candidate.image.copy()
                        break
                except Exception:
                    continue
        if image is None:
            continue
        if dest_name is None:
            image.convert("RGBA").save(ART_ROOT / f"{cid}.png")
        else:
            image = image.convert("RGBA")
            image.thumbnail((256, 256), Image.Resampling.LANCZOS)
            image.save(target / "thumb.webp", "WEBP", quality=90, method=6)
    return profiles


def profile_payload(cid: str, profiles: dict) -> dict:
    look = profiles["look"]
    blend = profiles["blend"]
    loop_by_type = {int(e.get("_loopAnimationType", -1)): e for e in blend.get("_loopAnimationDatas") or []}
    memory = loop_by_type.get(1000) or {}
    return {
        "source": "MementoMori Addressables 5.2.0 / Memory animation 1000",
        "memory": {
            "valid": bool(memory.get("_isValid", 0)),
            "eyeScale": float(memory.get("_memoryEyeScale", 1)),
            "blendTime": float(memory.get("_changeTime", 0.5)),
            "hideAnimationTypes": [int(value) for value in memory.get("_hideAnimationTypes") or []],
            "mouthInputGain": float(blend.get("_mouthInputGain", 8)),
            "mouthInputSmoothing": float(blend.get("_mouthInputSmoothing", 1)),
            "animationEvents": [
                {"type": int(e.get("_animationType", 0)), "time": float(e.get("_time", 0))}
                for e in blend.get("_animationEventDataList") or []
            ],
        },
        "look": {
            "parameters": {
                str(e.get("Name")): float(e.get("Factor", 0))
                for e in look.get("_lookParameters") or [] if e.get("Name")
            },
            "directionScale": {
                "x": float((look.get("_directionScale") or {}).get("x", 1)),
                "y": float((look.get("_directionScale") or {}).get("y", 1)),
                "width": float((look.get("_directionScale") or {}).get("width", 0)),
                "height": float((look.get("_directionScale") or {}).get("height", 0)),
            },
        },
        "home": {
            "source": "MementoMori MyPage loop animation types 0-3",
            "validLoops": {
                group: bool(loop_by_type.get(loop_type, {}).get("_isValid", 0))
                for group, loop_type in HOME_LOOP_TYPES.items()
            },
            "sourceLoopTypes": HOME_LOOP_TYPES,
        },
    }


def layout_payload(profiles: dict) -> dict:
    points = {
        int(e.get("CharacterBasePointType", -1)): e
        for e in (profiles.get("basepoint") or {}).get("_points") or []
    }

    def point(key):
        value = points.get(key)
        if not value:
            return None
        position = value.get("Position") or {}
        scale = value.get("Scale") or {}
        rotation = value.get("Rotation") or {}
        return {
            "x": float(position.get("x", 0)),
            "y": float(position.get("y", 0)),
            "scale": float(scale.get("x", 1)),
            "rotation": float(rotation.get("z", 0)),
        }

    payload = {"source": "MementoMori CharacterBasePointType 2 + 1000"}
    if point(2):
        payload["myPage"] = point(2)
    if point(1000):
        payload["memory"] = point(1000)
    return payload


def ogg_from_wav(wav: Path, target: Path, quality: str = "4", mono: bool = True) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix(".ogg.part.ogg")
    cmd = [str(FFMPEG), "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav), "-c:a", "libvorbis", "-q:a", quality]
    if mono:
        cmd += ["-ac", "1", "-ar", "48000"]
    cmd += [str(temp)]
    result = subprocess.run(cmd, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", "replace")[-600:])
    os.replace(temp, target)


def extract_audio_clip(bundle_paths: list[Path], target: Path, quality="4", mono=True) -> float:
    for bundle in bundle_paths:
        env = UnityPy.load(str(bundle))
        for obj in env.objects:
            if obj.type.name != "AudioClip":
                continue
            clip = obj.read()
            samples = clip.samples
            if not samples:
                continue
            sample_name, data = next(iter(samples.items()))
            WORK.mkdir(parents=True, exist_ok=True)
            wav = WORK / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', sample_name)}"
            wav.write_bytes(data)
            ogg_from_wav(wav, target, quality=quality, mono=mono)
            return float(clip.m_Length or 0)
    return 0.0


def extract_voice_and_songs(cid: str, catalog, strings: dict, profile_row: dict, captions: list[str]) -> tuple[list[str], list[str], list[dict]]:
    number = int(cid[-6:])
    target = CHAR_ROOT / cid / "voice"
    target.mkdir(parents=True, exist_ok=True)
    voice_paths = []
    voice_captions = []
    wanted = [f"Mypage_{i:03d}" for i in range(2, 8)]
    for stem in wanted:
        name = f"CV_JP_{number:06d}_{stem}.ogg"
        loc = next((l for l in catalog.iter_locations() if l.internal_id.endswith(name)), None)
        if not loc:
            log(f"{cid}: voice {name} missing")
            continue
        names = bundle_for(loc, catalog)
        if not names:
            continue
        bundle = download(names[0])
        dest = target / name
        if not dest.exists():
            extract_audio_clip([bundle], dest, quality="4", mono=True)
        voice_paths.append(f"./characters/{cid}/voice/{name}")
        voice_captions.append(captions[len(voice_paths) - 1] if len(voice_captions) < len(captions) else "")

    audio = {}
    durations = {}
    lrc = {}
    languages = {}
    for lang, file_name in (("ja", f"{cid}_SONG_JP.ogg"), ("en", f"{cid}_SONG_US.ogg")):
        loc = next((l for l in catalog.iter_locations() if l.internal_id.endswith(file_name)), None)
        if not loc:
            continue
        names = bundle_for(loc, catalog)
        if not names:
            continue
        bundle = download(names[0])
        dest = SONG_ROOT / lang / f"{cid}.ogg"
        duration = 0.0
        if dest.exists() and dest.stat().st_size > 0:
            # We only need a duration estimate for the approximate LRC.
            try:
                probe = subprocess.run(
                    [str(FFMPEG), "-hide_banner", "-i", str(dest)],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                )
                match = re.search(r"Duration: (\d+):(\d+):([\d.]+)", probe.stderr)
                if match:
                    duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
            except Exception:
                duration = 0.0
            if not duration:
                duration = 180.0
        else:
            duration = extract_audio_clip([bundle], dest, quality="6", mono=False)
        if not duration:
            continue
        audio[lang] = f"/assets/memento/songs/{lang}/{cid}.ogg"
        durations[lang] = duration
        languages[lang] = {
            "title": read_text(profile_row.get("LamentJPKey" if lang == "ja" else "LamentUSKey"), strings)
            or read_text(profile_row.get("LamentJPKey"), strings),
            "artist": read_text(profile_row.get("VocalJPKey" if lang == "ja" else "VocalUSKey"), strings)
            or read_text(profile_row.get("VocalJPKey"), strings),
            "lyrics": read_text(profile_row.get("LyricsJPKey" if lang == "ja" else "LyricsUSKey"), strings),
        }
    song_entries = []
    if audio:
        ja = languages.get("ja") or languages.get("en") or {}
        en = languages.get("en") or languages.get("ja") or {}
        lrc = {}
        for lang, item in languages.items():
            lines = [line for line in item.get("lyrics", "").split("\n") if line and not line.startswith("Song by")]
            if not lines:
                lrc[lang] = ""
                continue
            duration = durations.get(lang, 180.0)
            usable = max(1.0, duration - 10.0)
            step = usable / max(1, len(lines))
            stamps = []
            for index, line in enumerate(lines):
                stamp = 8.0 + index * step
                minutes = int(stamp // 60)
                seconds = stamp - minutes * 60
                stamps.append(f"[{minutes:02d}:{seconds:05.2f}]{line}")
            lrc[lang] = "\n".join(stamps)
        if "ja" not in lrc:
            lrc["ja"] = lrc.get("en", "")
        if "en" not in lrc:
            lrc["en"] = lrc.get("ja", "")
        song_entries.append({
            "characterId": cid,
            "number": number,
            "name": "",
            "title": {"ja": ja.get("title") or "", "en": en.get("title") or ja.get("title") or ""},
            "artist": {"ja": ja.get("artist") or "", "en": en.get("artist") or ja.get("artist") or ""},
            "audio": audio,
            "lrc": lrc,
            "duration": max(durations.values()) if durations else 180.0,
            "lyricTiming": "estimated-from-profile",
        })
    return voice_paths, voice_captions, song_entries


def main() -> int:
    CHAR_ROOT.mkdir(parents=True, exist_ok=True)
    ART_ROOT.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)
    log("parsing Addressables catalog")
    catalog = parse_json(CATALOG.read_text(encoding="utf-8"))
    strings = {
        row.get("StringKey"): row.get("Text")
        for row in msgpack.unpackb((MASTER / "TextResourceZhCnMB").read_bytes(), raw=False)
        if row.get("StringKey") and row.get("Text")
    }
    profiles = {int(row.get("Id", 0)): row for row in msgpack.unpackb((MASTER / "CharacterProfileMB").read_bytes(), raw=False)}
    characters = {int(row.get("Id", 0)): row for row in msgpack.unpackb((MASTER / "CharacterMB").read_bytes(), raw=False)}
    detail_voices = msgpack.unpackb((MASTER / "CharacterDetailVoiceMB").read_bytes(), raw=False)
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    existing = {entry["id"]: entry for entry in manifest.get("characters", [])}
    songs_manifest = json.loads(SONGS.read_text(encoding="utf-8"))
    songs = songs_manifest.setdefault("songs", {})

    for cid in TARGETS:
        number = int(cid[-6:])
        if (CHAR_ROOT / cid / "model3.json").exists():
            log(f"{cid}: already imported, skipping body extraction")
            char_profiles = {}
            for kind in ("look", "blend", "basepoint", "effect"):
                path = CHAR_ROOT / cid / f"{cid}_{kind}.json"
                if path.exists():
                    char_profiles[kind] = json.loads(path.read_text(encoding="utf-8"))
        else:
            char_profiles = extract_character(cid, catalog)
        cm = characters[number]
        name = read_text(cm.get("NameKey"), strings) or cid
        subname = read_text(cm.get("Name2Key"), strings)
        pr = profiles.get(number) or {}
        rows = sorted(
            [row for row in detail_voices if int(row.get("CharacterId", 0)) == number],
            key=lambda row: (int(row.get("SortOrder", 0)), int(row.get("Id", 0))),
        )
        captions = [read_text(row.get("SubtitleKey"), strings) for row in rows[:6] if read_text(row.get("SubtitleKey"), strings)]
        voice_paths, voice_captions, song_entries = extract_voice_and_songs(cid, catalog, strings, pr, captions)
        manifest_entry = {
            "id": cid,
            "number": number,
            "name": name,
            "name2": subname,
            "model": f"./characters/{cid}/model3.json",
            "texture": f"./characters/{cid}/texture_00.webp",
            "thumb": f"./characters/{cid}/thumb.webp",
            "voices": voice_paths,
            "captions": voice_captions,
            "motionProfile": profile_payload(cid, char_profiles),
            "layout": layout_payload(char_profiles),
            "source": "MementoMori 5.2.0 Addressables / CDN",
        }
        existing[cid] = manifest_entry
        for entry in song_entries:
            entry["name"] = name
            songs[str(number)] = entry
        log(f"{cid}: {name} imported · voices {len(voice_paths)} · songs {len(song_entries)}")

    manifest["characters"] = sorted(existing.values(), key=lambda entry: entry.get("number", 0))
    manifest["source"] = "MementoMori / lucky-koi assets"
    manifest["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    songs_manifest["songs"] = dict(sorted(songs.items(), key=lambda item: int(item[0])))
    songs_manifest["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    SONGS.write_text(json.dumps(songs_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    log(f"characters.json: {len(manifest['characters'])} characters; songs: {len(songs)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
