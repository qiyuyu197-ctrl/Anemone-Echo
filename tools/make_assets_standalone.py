#!/usr/bin/env python3
"""Turn the lucky-koi junction mirrors into a hardlinked standalone asset set.

The files stay on the same NTFS volume, so this consumes no meaningful extra
disk space, but D:\\Anemone-Echo no longer breaks if D:\\lucky-koi is moved or
deleted. Run once after checkout/cloning on this machine.
"""
from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

ROOT = Path(r"D:\Anemone-Echo")
MEMENTO = ROOT / "public/assets/memento"
SOURCE = Path(r"D:\lucky-koi\public/assets/memento")
NAMES = ["characters", "songs", "fonts", "vendor", "ui", "personas"]
STAGE_SUFFIX = ".hardlink-stage"


def is_junction(path: Path) -> bool:
    try:
        return bool(getattr(os.path, "isjunction", lambda _p: False)(path))
    except OSError:
        return False


def mirror_with_links(source: Path, target: Path) -> tuple[int, int]:
    count = 0
    bytes_total = 0
    target.mkdir(parents=True, exist_ok=True)
    for current, dirs, files in os.walk(source, followlinks=False):
        relative = Path(current).relative_to(source)
        destination_dir = target / relative
        destination_dir.mkdir(parents=True, exist_ok=True)
        for name in files:
            src = Path(current) / name
            dst = destination_dir / name
            if dst.exists():
                continue
            try:
                os.link(src, dst)
            except OSError:
                shutil.copy2(src, dst)
            count += 1
            try:
                bytes_total += dst.stat().st_size
            except OSError:
                pass
    return count, bytes_total


def main() -> int:
    if not SOURCE.is_dir():
        print(f"source missing: {SOURCE}")
        return 1
    for name in NAMES:
        source = SOURCE / name
        target = MEMENTO / name
        if not source.is_dir():
            print(f"skip {name}: source absent")
            continue
        if target.exists() and target.is_dir() and not is_junction(target) and not target.is_symlink():
            print(f"skip {name}: already a real directory")
            continue
        stage = target.with_name(target.name + STAGE_SUFFIX)
        if stage.exists():
            shutil.rmtree(stage)
        print(f"{name}: hardlinking ...")
        count, total = mirror_with_links(source, stage)
        if target.exists():
            if not (is_junction(target) or target.is_symlink()):
                print(f"refusing to replace non-junction {target}")
                shutil.rmtree(stage, ignore_errors=True)
                return 2
            os.rmdir(target)  # removes the reparse point only
        target = target
        os.replace(stage, target)
        print(f"  {count:,} files · {total / 1024 / 1024:.1f} MB mirrored")
    leftovers = [name for name in NAMES if (MEMENTO / (name + STAGE_SUFFIX)).exists()]
    if leftovers:
        print(f"leftover staging dirs: {leftovers}")
        return 3
    print("standalone asset mirror ready")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
