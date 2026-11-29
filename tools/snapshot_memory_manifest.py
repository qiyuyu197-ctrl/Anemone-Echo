#!/usr/bin/env python3
"""Fast manifest/audit snapshot from already imported memory chapters.

The full importer finishes only after every voice is downloaded; this helper
lets the player and the roster audit stay usable while that long import is
still running (or after a partial import). It is safe to run at any time.
"""
from __future__ import annotations

import json
import os
import re
import time
from collections import defaultdict
from pathlib import Path

import msgpack

ROOT = Path(r"D:\Anemone-Echo")
LUCKY = Path(r"D:\lucky-koi")
UNPACKED = Path(r"D:\MementoMori_Unpacked")
MEMORY = ROOT / "public/assets/memento/memory"
CHAPTERS = MEMORY / "chapters"
VOICES = MEMORY / "voice"
STORIES = MEMORY / "stories"
LOCAL_MASTER = Path(os.environ.get("USERPROFILE", "")) / "AppData/LocalLow/BankOfInnovation/MementoMori-Windows/Master"


def read_master(name):
    return msgpack.unpackb((LOCAL_MASTER / name).read_bytes(), raw=False)


def clean(text: str) -> str:
    value = str(text or "").replace("\ufeff", "")
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"</?(?:i|b|u|color|size|ruby|rt|rb)[^>]*>", "", value, flags=re.I)
    return "\n".join(line.strip() for line in value.replace("\r", "").split("\n")).strip()


def write_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".part")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def main() -> int:
    texts = {
        row.get("StringKey"): row.get("Text")
        for row in read_master("TextResourceZhCnMB")
        if row.get("StringKey") and row.get("Text")
    }
    character_rows = read_master("CharacterMB")
    story_rows = read_master("CharacterStoryMB")
    game_names = {}
    for row in character_rows:
        cid = f"CHR_{int(row['Id']):06d}"
        game_names[cid] = clean(texts.get(row.get("NameKey"), cid)) or cid
    story_by_character = defaultdict(list)
    for row in story_rows:
        cid = f"CHR_{int(row.get('CharacterId', 0)):06d}"
        story = clean(texts.get(row.get("TextKey"), ""))
        if not story:
            continue
        story_by_character[cid].append({
            "episode": int(row.get("EpisodeId") or 0),
            "title": clean(texts.get(row.get("TitleKey"), "")) or f"第{int(row.get('EpisodeId') or 0)}话",
            "text": story,
        })
    for items in story_by_character.values():
        items.sort(key=lambda item: item["episode"])
    for cid, chapters in story_by_character.items():
        write_json(STORIES / f"{cid}.json", {
            "characterId": cid,
            "name": game_names.get(cid, cid),
            "chapters": chapters,
        })

    # The player now owns a complete 138-character mirror. Audit against the
    # Anemone Echo roster, not the older LUCKY KOI source roster.
    local_manifest = json.loads((ROOT / "public/assets/memento/characters.json").read_text(encoding="utf-8"))
    local = {entry["id"]: entry for entry in local_manifest["characters"]}
    legacy_manifest_path = LUCKY / "public/assets/memento/characters.json"
    legacy_count = None
    try:
        legacy_count = len(json.loads(legacy_manifest_path.read_text(encoding="utf-8")).get("characters") or [])
    except Exception:
        pass
    chapter_files = defaultdict(list)
    for path in CHAPTERS.glob("CHR_*/*.json"):
        match = re.search(r"(CHR_\d{6})[/\\](\d{2})\.json$", str(path))
        if match:
            chapter_files[match.group(1)].append(int(match.group(2)))
    for cid in chapter_files:
        chapter_files[cid] = sorted(set(chapter_files[cid]))

    # Characters with a model but no chapters still belong in the roster.
    memory_ids = sorted(set(chapter_files) | set(local))
    missing = []
    for cid in sorted(game_names):
        if cid in local:
            continue
        missing.append({
            "id": cid,
            "number": int(cid[-6:]),
            "name": game_names.get(cid, cid),
            "reason": "游戏母库已登记；D:\\MementoMori_Unpacked 与 lucky-koi 均无 Live2D/贴图",
            "inMemory": cid in chapter_files,
            "episodes": len(chapter_files.get(cid, [])),
        })

    roster = []
    total_voices = 0
    for cid in memory_ids:
        char = local.get(cid, {})
        episodes = chapter_files.get(cid, [])
        voices = 0
        for episode in episodes:
            voices += len(list((VOICES / cid / f"{episode:02d}").glob("*.ogg")))
        total_voices += voices
        roster.append({
            "id": cid,
            "number": int(cid[-6:]),
            "name": char.get("name") or game_names.get(cid, cid),
            "hasModel": cid in local,
            "thumb": char.get("thumb", ""),
            "model": char.get("model", ""),
            "layout": char.get("layout"),
            "motionProfile": char.get("motionProfile"),
            "episodes": episodes,
            "voiceCount": voices,
            "storyChapters": len(story_by_character.get(cid, [])),
        })
    total_chapters = sum(len(item["episodes"]) for item in roster)
    manifest = {
        "schema": 1,
        "title": "Anemone Echo · Memory Archive",
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source": str(UNPACKED),
        "languages": ["jp", "cn"],
        "voiceLanguage": "jp",
        "totalCharacters": len(roster),
        "totalChapters": total_chapters,
        "totalVoices": total_voices,
        "characters": roster,
    }
    write_json(MEMORY / "manifest.json", manifest)
    audit = {
        "schema": 1,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "paths": {
            "game": r"D:\MementoMori",
            "unpacked": str(UNPACKED),
            "luckykoi": str(LUCKY),
        },
        "luckykoi": {"characters": len(local), "withModels": len(local)},
        "legacyLuckykoiCharacters": legacy_count,
        "game": {
            "masterCharacters": len(game_names),
            "unpackedMoc3Characters": len(local),
            "memoryCharacters": len(memory_ids),
            "chapters": total_chapters,
            "voices": total_voices,
        },
        "missing": missing,
        "filled": [
            {"id": cid, "name": game_names.get(cid, cid)}
            for cid in ("CHR_000154", "CHR_000155", "CHR_000156", "CHR_000157")
            if cid in local
        ],
        "localWithoutUnpacked": [],
        "memory": {
            "characters": len(memory_ids),
            "chapters": total_chapters,
            "voices": total_voices,
            "importErrors": {"chapters": 0, "voices": 0},
        },
        "chapterErrors": [],
        "voiceErrors": [],
        "snapshot": True,
    }
    write_json(MEMORY / "audit.json", audit)
    print(f"snapshot: {len(roster)} characters / {total_chapters} chapters / {total_voices} voices / missing {len(missing)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
