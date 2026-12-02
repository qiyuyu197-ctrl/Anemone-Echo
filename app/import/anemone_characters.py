#!/usr/bin/env python3
"""Anemone Echo · 从游戏本体补齐角色。

由应用内的「名册核对 → 游戏本体」调用，也可以直接跑命令行：

    py app/import/anemone_characters.py --game-dir "D:\\MementoMori" --characters CHR_000158
    py app/import/anemone_characters.py --game-dir "D:\\MementoMori" --auto --dry-run

流程
----
1. 找到本机的 Addressables catalog（`com.unity.addressables/*.json`，取最新）与
   `Master/CharacterMB`、`CharacterProfileMB` 等 msgpack 母库；
2. 对每个目标角色解析出 Live2D / 图标 / 首页语音 / 角色曲所在的 bundle，
   从官方 CDN 下载（有缓存就复用）；
3. 用 AssetStudioModCLI 把 Cubism 的 moc3 / motions / physics 还原成播放器要的形状；
4. 用 UnityPy 读出 look / blend / basepoint 档案与图标；
5. 写回 `characters.json`、`songs.json` 与角色素材目录。

依赖（缺哪个都会在日志里点名）：UnityPy、msgpack、addressablestools、Pillow、
AssetStudioModCLI（Live2D 导出）、ffmpeg（wav → ogg）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

CDN = "https://cdn-mememori.akamaized.net/asset/MementoMori/Win64/"
LOCAL_LOW = Path(os.path.expandvars(r"%USERPROFILE%\AppData\LocalLow\BankOfInnovation\MementoMori-Windows"))

# 源动画名 -> (Anemone Echo 动作组, 淡入时间)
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

CFG: dict = {}


def bootstrap_paths() -> None:
    """把仓库里自带的 Python 库目录放进 sys.path（开发机上是 .tmp/memory-python）。"""
    root = Path(__file__).resolve().parents[2]
    candidates = [
        os.environ.get("ANEMONE_PY_PATH") or "",
        str(root / ".tmp" / "memory-python"),
        str(root / ".cache" / "pylib"),
        str(root / "vendor" / "pylib"),
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_dir() and candidate not in sys.path:
            sys.path.insert(0, candidate)


bootstrap_paths()


def emit(kind: str, **payload) -> None:
    """给应用读的机器可读事件；普通日志另外走 print。"""
    print("@@" + json.dumps({"kind": kind, **payload}, ensure_ascii=False), flush=True)


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def fail(message: str) -> "SystemExit":
    emit("error", message=message)
    return SystemExit(message)


def load_deps() -> tuple:
    try:
        import msgpack  # noqa: F401
        import UnityPy  # noqa: F401
        from PIL import Image  # noqa: F401
        from addressablestools import parse_json  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        raise fail(
            "缺少解析素材用的 Python 库。请先安装：py -m pip install UnityPy msgpack addressablestools Pillow\n"
            f"原始错误：{exc}"
        )
    import msgpack
    import UnityPy
    from PIL import Image
    from addressablestools import parse_json
    return msgpack, UnityPy, Image, parse_json


def newest_catalog(folder: Path) -> Path:
    files = sorted(folder.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    if not files:
        raise fail(f"在 {folder} 里没有找到 Addressables catalog（*.json）")
    return files[0]


def resolve_paths(args) -> dict:
    """把用户给的游戏位置收成 catalog / 母库 / 客户端素材根。"""
    raw = (args.game_dir or os.environ.get("MEMENTOMORI_DIR") or "").strip().strip('"')
    local_low = Path(raw) if raw and (Path(raw) / "Master").is_dir() else LOCAL_LOW
    if raw and not local_low.is_dir():
        maybe = Path(raw)
        if (maybe / "MementoMori_Data").is_dir() or (maybe / "MementoMori.exe").is_file():
            # 只给了游戏安装目录：母库仍然在 LocalLow 下。
            local_low = LOCAL_LOW
        else:
            raise fail(f"这个位置里没有 MementoMori 的数据：{raw}（需要包含 Master 目录，或指向游戏安装目录）")
    if not local_low.is_dir():
        raise fail(
            "找不到游戏的母库目录。请先启动一次 MementoMori（会生成 "
            r"%USERPROFILE%\AppData\LocalLow\BankOfInnovation\MementoMori-Windows），"
            "或在设置里直接指向它。"
        )
    master = local_low / "Master"
    if not master.is_dir():
        raise fail(f"{local_low} 里没有 Master 目录；请先启动一次游戏让它下载母库。")
    catalog = Path(args.catalog) if args.catalog else newest_catalog(local_low / "com.unity.addressables")
    return {"localLow": local_low, "master": master, "catalog": catalog}


def read_text(key, strings: dict) -> str:
    value = strings.get(key) or ""
    value = str(value).replace("\ufeff", "")
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"<[^>]+>", "", value)
    return "\n".join(line.strip() for line in value.replace("\r", "").split("\n")).strip()


def bundle_for(loc, catalog) -> list:
    resources = catalog.resources.get(loc.dependency_key) if loc and loc.dependency_key else []
    names = []
    for res in resources or []:
        name = str(res.primary_key or "")
        if name.endswith(".bundle"):
            names.append(name)
    return names


def choose_main_bundle(catalog, cid: str) -> str:
    sizes = []
    for loc in catalog.iter_locations():
        if f"/Characters/{cid}/" not in str(loc.internal_id or ""):
            continue
        for res in (catalog.resources.get(loc.dependency_key) or []) if loc.dependency_key else []:
            name = str(res.primary_key or "")
            if not name.endswith(".bundle"):
                continue
            try:
                sizes.append((int(getattr(res.data, "bundle_size", 0) or 0), name))
            except Exception:  # noqa: BLE001
                pass
    if not sizes:
        raise RuntimeError(f"{cid}: 游戏 catalog 里没有这个角色的素材包")
    return max(sizes)[1]


def download(bundle: str) -> Path:
    cache = CFG["cache"]
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / bundle
    if target.exists() and target.stat().st_size > 0:
        emit("progress", step="download", bundle=bundle, cached=True)
        return target
    url = CDN + bundle
    last = None
    emit("progress", step="download", bundle=bundle, cached=False)
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=180) as response:
                data = response.read()
            if not data:
                raise ValueError("empty response")
            part = target.with_suffix(".part")
            part.write_bytes(data)
            os.replace(part, target)
            return target
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(0.8 * (attempt + 1))
    raise RuntimeError(f"下载失败 {bundle}: {last}")


def asset_studio() -> Path:
    value = CFG.get("asset_studio")
    if not value:
        raise fail(
            "缺少 AssetStudioModCLI：应用会在「游戏本体」面板里自动下载，"
            "也可以手动指定路径（AssetStudioModCLI.exe）。"
        )
    path = Path(value)
    if not path.is_file():
        raise fail(f"AssetStudioModCLI 不存在：{path}")
    return path


def ffmpeg() -> Path | None:
    value = CFG.get("ffmpeg")
    if value and Path(value).is_file():
        return Path(value)
    found = shutil.which("ffmpeg")
    return Path(found) if found else None


def export_live2d(cid: str) -> Path:
    studio = asset_studio()
    main_bundle = choose_main_bundle(CFG["catalog"], cid)
    log(f"{cid}: 素材包 {main_bundle}")
    bundle_path = download(main_bundle)
    export_root = CFG["work"] / cid / "live2d"
    if export_root.exists():
        shutil.rmtree(export_root)
    export_root.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(studio), str(bundle_path),
        "-m", "live2d",
        "--l2d-motion-mode", "animationClip",
        "--l2d-search-by-filename",
        "--l2d-smooth-motions",
        "-o", str(export_root),
        "--overwrite-existing",
        "--log-level", "error",
    ]
    result = subprocess.run(cmd, cwd=str(studio.parent), capture_output=True, text=True,
                            encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(f"AssetStudio 导出失败：{(result.stderr or result.stdout)[-1200:]}")
    exported = export_root / "Live2DOutput/Assets/AddressableConvertAssets/Characters" / cid / "model"
    if not exported.exists():
        raise RuntimeError(f"AssetStudio 没有导出这个角色的模型：{exported}")
    return bundle_path, exported


def install_model(cid: str) -> dict:
    bundle_path, exported = export_live2d(cid)
    target = CFG["char_root"] / cid
    target.mkdir(parents=True, exist_ok=True)
    motions_dir = target / "motions"
    if motions_dir.exists():
        shutil.rmtree(motions_dir)
    motions_dir.mkdir()

    Image = CFG["Image"]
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
    motion_groups = {}
    for group, (source_name, fade) in MOTIONS.items():
        candidate = exported / "motions" / f"{source_name}.motion3.json"
        if not candidate.exists():
            continue
        try:
            payload = json.loads(candidate.read_text(encoding="utf-8"))
            if not payload.get("Curves"):
                continue
        except Exception:  # noqa: BLE001
            continue
        shutil.copy2(candidate, motions_dir / f"{group}.motion3.json")
        motion_groups[group] = [{"File": f"motions/{group}.motion3.json", "FadeInTime": fade}]
    if "Idle" not in motion_groups:
        raise RuntimeError(f"{cid}: 没有导出 Idle 动作")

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

    # 档案（look / blend / basepoint / effect）与图标来自同一个 bundle。
    UnityPy = CFG["UnityPy"]
    profiles = {}
    env = UnityPy.load(str(bundle_path))
    for obj in env.objects:
        if obj.type.name != "MonoBehaviour":
            continue
        try:
            tree = obj.read_typetree()
        except Exception:  # noqa: BLE001
            continue
        name = str(tree.get("m_Name") or "")
        if name in (f"{cid}_look", f"{cid}_blend", f"{cid}_basepoint", f"{cid}_effect"):
            kind = name.rsplit("_", 1)[-1]
            profiles[kind] = tree
            (target / f"{cid}_{kind}.json").write_text(
                json.dumps(tree, ensure_ascii=False, indent=1), encoding="utf-8")

    catalog = CFG["catalog"]
    for suffix, dest_name in (("_00_l", None), ("_00_s", "thumb")):
        icon_key = f"CharacterIcon/{cid}/{cid}{suffix}.png"
        icon_loc = next((l for l in catalog.iter_locations() if str(l.internal_id or "").endswith(icon_key)), None)
        if not icon_loc:
            log(f"{cid}: 没有 {suffix} 图标")
            continue
        names = bundle_for(icon_loc, catalog)
        if not names:
            continue
        icon_env = UnityPy.load(str(download(names[0])))
        image = None
        for obj in icon_env.objects:
            if obj.type.name in ("Texture2D", "Sprite"):
                try:
                    candidate = obj.read()
                    if hasattr(candidate, "image") and candidate.image.width > 16:
                        image = candidate.image.copy()
                        break
                except Exception:  # noqa: BLE001
                    continue
        if image is None:
            continue
        if dest_name is None:
            image.convert("RGBA").save(CFG["art_root"] / f"{cid}.png")
        else:
            image = image.convert("RGBA")
            image.thumbnail((256, 256), Image.Resampling.LANCZOS)
            image.save(target / "thumb.webp", "WEBP", quality=90, method=6)
    if "look" not in profiles or "blend" not in profiles:
        raise RuntimeError(f"{cid}: 缺少 look / blend 档案")
    return profiles


def profile_payload(profiles: dict) -> dict:
    look = profiles["look"]
    blend = profiles["blend"]
    loop_by_type = {int(e.get("_loopAnimationType", -1)): e for e in blend.get("_loopAnimationDatas") or []}
    memory = loop_by_type.get(1000) or {}
    return {
        "source": "MementoMori Addressables / Memory animation 1000",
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
    encoder = ffmpeg()
    if not encoder:
        raise fail("缺少 ffmpeg：语音与角色曲需要它把 wav 转成 ogg。")
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_suffix(".ogg.part.ogg")
    cmd = [str(encoder), "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav),
           "-c:a", "libvorbis", "-q:a", quality]
    if mono:
        cmd += ["-ac", "1", "-ar", "48000"]
    cmd += [str(temp)]
    result = subprocess.run(cmd, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", "replace")[-600:])
    os.replace(temp, target)


def extract_audio_clip(bundle_paths: list, target: Path, quality="4", mono=True) -> float:
    UnityPy = CFG["UnityPy"]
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
            work = CFG["work"]
            work.mkdir(parents=True, exist_ok=True)
            wav = work / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', sample_name)}"
            wav.write_bytes(data)
            ogg_from_wav(wav, target, quality=quality, mono=mono)
            return float(clip.m_Length or 0)
    return 0.0


def extract_voice_and_songs(cid: str, strings: dict, profile_row: dict, captions: list):
    catalog = CFG["catalog"]
    number = int(cid[-6:])
    target = CFG["char_root"] / cid / "voice"
    target.mkdir(parents=True, exist_ok=True)
    voice_paths = []
    voice_captions = []
    for stem in [f"Mypage_{i:03d}" for i in range(2, 8)]:
        name = f"CV_JP_{number:06d}_{stem}.ogg"
        loc = next((l for l in catalog.iter_locations() if str(l.internal_id or "").endswith(name)), None)
        if not loc:
            log(f"{cid}: 没有 {name}")
            continue
        names = bundle_for(loc, catalog)
        if not names:
            continue
        bundle = download(names[0])
        dest = target / name
        if not dest.exists():
            extract_audio_clip([bundle], dest, quality="4", mono=True)
        voice_paths.append(f"./characters/{cid}/voice/{name}")
        voice_captions.append(captions[len(voice_captions)] if len(voice_captions) < len(captions) else "")

    audio = {}
    durations = {}
    languages = {}
    encoder = ffmpeg()
    for lang, file_name in (("ja", f"{cid}_SONG_JP.ogg"), ("en", f"{cid}_SONG_US.ogg")):
        loc = next((l for l in catalog.iter_locations() if str(l.internal_id or "").endswith(file_name)), None)
        if not loc:
            continue
        names = bundle_for(loc, catalog)
        if not names:
            continue
        bundle = download(names[0])
        dest = CFG["song_root"] / lang / f"{cid}.ogg"
        duration = 0.0
        if dest.exists() and dest.stat().st_size > 0:
            try:
                probe = subprocess.run([str(encoder), "-hide_banner", "-i", str(dest)],
                                       capture_output=True, text=True, encoding="utf-8", errors="replace")
                match = re.search(r"Duration: (\d+):(\d+):([\d.]+)", probe.stderr)
                if match:
                    duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
            except Exception:  # noqa: BLE001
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
            lines = [line for line in (item.get("lyrics") or "").split("\n") if line and not line.startswith("Song by")]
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
        lrc.setdefault("ja", lrc.get("en", ""))
        lrc.setdefault("en", lrc.get("ja", ""))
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


def plan_characters(args, catalog, strings: dict, characters: dict) -> list:
    """哪些角色真的能补：要能在 catalog 里找到模型包。"""
    import re as _re
    text_ids = set()
    for loc in catalog.iter_locations():
        internal = str(loc.internal_id or "")
        match = _re.search(r"Characters/(CHR_\d{6})/model/", internal)
        if match:
            text_ids.add(match.group(1))
    requested = [item.strip().upper() for item in (args.characters or "").split(",") if item.strip()]
    requested = [item if item.startswith("CHR_") else f"CHR_{int(item):06d}" for item in requested]
    if args.auto:
        requested = sorted(text_ids)
        if args.since:
            floor = int(args.since)
            requested = [cid for cid in requested if int(cid[-6:]) > floor]
    plan = []
    for cid in requested:
        number = int(cid[-6:])
        row = characters.get(number) or {}
        name = read_text(row.get("NameKey"), strings) or cid
        plan.append({
            "id": cid,
            "number": number,
            "name": name,
            "importable": cid in text_ids,
            "hasModel": (CFG["char_root"] / cid / "model3.json").is_file(),
        })
    return plan


def main() -> int:
    parser = argparse.ArgumentParser(description="从 MementoMori 本体补齐角色到 Anemone Echo")
    parser.add_argument("--game-dir", default="", help="游戏安装目录，或 MementoMori-Windows 数据目录")
    parser.add_argument("--root", default="", help="Anemone Echo 根目录（默认为本文件上两级）")
    parser.add_argument("--catalog", default="", help="指定 Addressables catalog（默认取最新）")
    parser.add_argument("--characters", default="", help="逗号分隔的角色编号，例如 CHR_000158,CHR_000159")
    parser.add_argument("--auto", action="store_true", help="自动取 catalog 里所有可导入角色")
    parser.add_argument("--since", default="", help="配合 --auto：只补编号大于它的角色")
    parser.add_argument("--asset-studio", default="", help="AssetStudioModCLI.exe 路径")
    parser.add_argument("--ffmpeg", default="", help="ffmpeg 路径")
    parser.add_argument("--dry-run", action="store_true", help="只解析依赖与素材，不写文件")
    parser.add_argument("--skip-voice", action="store_true", help="跳过语音与角色曲")
    args = parser.parse_args()

    deps = load_deps()
    msgpack, UnityPy, Image, parse_json = deps

    root = Path(args.root) if args.root else Path(__file__).resolve().parents[2]
    public = root / "public" / "assets" / "memento"
    if not (public / "characters.json").is_file():
        raise fail(f"{root} 看起来不是 Anemone Echo 目录（缺少 public/assets/memento/characters.json）")

    paths = resolve_paths(args)
    CFG.update({
        "root": root,
        "char_root": public / "characters",
        "art_root": public / "art",
        "song_root": public / "songs",
        "manifest": public / "characters.json",
        "songs": public / "songs.json",
        "cache": root / ".cache" / "missing-characters",
        "work": root / ".cache" / "missing-work",
        "catalog_path": paths["catalog"],
        "asset_studio": args.asset_studio or os.environ.get("ANEMONE_ASSET_STUDIO", ""),
        "ffmpeg": args.ffmpeg or os.environ.get("ANEMONE_FFMPEG", ""),
    })
    CFG["UnityPy"] = UnityPy
    CFG["Image"] = Image
    for key in ("char_root", "art_root", "song_root", "work"):
        CFG[key].mkdir(parents=True, exist_ok=True)

    catalog = parse_json(paths["catalog"].read_text(encoding="utf-8"))
    CFG["catalog"] = catalog
    emit("catalog", file=str(paths["catalog"]), bytes=paths["catalog"].stat().st_size)

    master = paths["master"]
    strings = {
        row.get("StringKey"): row.get("Text")
        for row in msgpack.unpackb((master / "TextResourceZhCnMB").read_bytes(), raw=False)
        if row.get("StringKey") and row.get("Text")
    }
    profiles = {int(row.get("Id", 0)): row for row in msgpack.unpackb((master / "CharacterProfileMB").read_bytes(), raw=False)}
    characters = {int(row.get("Id", 0)): row for row in msgpack.unpackb((master / "CharacterMB").read_bytes(), raw=False)}
    detail_voices = msgpack.unpackb((master / "CharacterDetailVoiceMB").read_bytes(), raw=False)

    plan = plan_characters(args, catalog, strings, characters)
    emit("plan", items=plan)
    if not plan:
        log("没有要补的角色。")
        emit("done", imported=[], failed=[])
        return 0
    if args.dry_run:
        for item in plan:
            log(f"{item['id']} {item['name']}: {'可补齐' if item['importable'] else '游戏里没有模型包'}，"
                f"{'已存在' if item['hasModel'] else '尚未导入'}")
        emit("done", imported=[], failed=[], dryRun=True)
        return 0

    manifest = json.loads(CFG["manifest"].read_text(encoding="utf-8"))
    existing = {entry["id"]: entry for entry in manifest.get("characters", [])}
    songs_manifest = json.loads(CFG["songs"].read_text(encoding="utf-8"))
    songs = songs_manifest.setdefault("songs", {})
    imported, failed = [], []

    for item in plan:
        cid = item["id"]
        number = item["number"]
        try:
            emit("character", id=cid, state="start", name=item["name"])
            if not item["importable"]:
                raise RuntimeError("游戏 catalog 里还没有这个角色的模型包（要等游戏放出素材）")
            model_path = CFG["char_root"] / cid / "model3.json"
            if model_path.exists():
                log(f"{cid}: 模型已在本地，只补档案与语音")
                char_profiles = {}
                for kind in ("look", "blend", "basepoint", "effect"):
                    path = CFG["char_root"] / cid / f"{cid}_{kind}.json"
                    if path.exists():
                        char_profiles[kind] = json.loads(path.read_text(encoding="utf-8"))
                if not char_profiles:
                    char_profiles = install_model(cid)
            else:
                char_profiles = install_model(cid)

            row = characters.get(number) or {}
            name = read_text(row.get("NameKey"), strings) or cid
            subname = read_text(row.get("Name2Key"), strings)
            pr = profiles.get(number) or {}
            rows = sorted(
                [entry for entry in detail_voices if int(entry.get("CharacterId", 0)) == number],
                key=lambda entry: (int(entry.get("SortOrder", 0)), int(entry.get("Id", 0))),
            )
            captions = [read_text(entry.get("SubtitleKey"), strings) for entry in rows[:6]]
            captions = [text for text in captions if text]

            if args.skip_voice:
                voice_paths, voice_captions, song_entries = [], [], []
            else:
                voice_paths, voice_captions, song_entries = extract_voice_and_songs(cid, strings, pr, captions)

            entry = {
                "id": cid,
                "number": number,
                "name": name,
                "name2": subname,
                "model": f"./characters/{cid}/model3.json",
                "texture": f"./characters/{cid}/texture_00.webp",
                "thumb": f"./characters/{cid}/thumb.webp",
                "voices": voice_paths,
                "captions": voice_captions,
                "motionProfile": profile_payload(char_profiles),
                "layout": layout_payload(char_profiles),
                "source": "MementoMori Addressables / CDN",
            }
            existing[cid] = entry
            for song in song_entries:
                song["name"] = name
                songs[str(number)] = song
            imported.append({"id": cid, "number": number, "name": name,
                             "voices": len(voice_paths), "songs": len(song_entries)})
            emit("character", id=cid, state="done", name=name)
            log(f"{cid}: {name} 已补齐 · 语音 {len(voice_paths)} 条 · 歌曲 {len(song_entries)} 首")
        except Exception as exc:  # noqa: BLE001
            failed.append({"id": cid, "name": item["name"], "error": str(exc)[:400]})
            emit("character", id=cid, state="failed", name=item["name"], error=str(exc)[:400])
            log(f"{cid}: {exc}")

    if imported:
        manifest["characters"] = sorted(existing.values(), key=lambda entry: entry.get("number", 0))
        manifest["source"] = "MementoMori / lucky-koi assets"
        manifest["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        CFG["manifest"].write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        songs_manifest["songs"] = dict(sorted(songs.items(), key=lambda item: int(item[0])))
        songs_manifest["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        CFG["songs"].write_text(json.dumps(songs_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        log(f"characters.json: {len(manifest['characters'])} 位；songs: {len(songs)} 首")
    emit("done", imported=imported, failed=failed)
    return 0 if not failed else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001
        emit("error", message=str(error))
        raise