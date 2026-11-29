"""Backfill scene metadata into existing chapters using local game data only."""
import argparse
from collections import Counter
import json
from pathlib import Path

from memory_timeline import attach_timeline


def unpacked_scripts(roots):
    for root in roots:
        for script in sorted(root.rglob('MEM_*_JP.json')):
            yield json.loads(script.read_text(encoding='utf-8-sig'))


def cached_scripts(roots):
    # Keep Unity dependencies optional for users who already have unpacked JSON.
    from import_memory import Catalog, collect_memory_index, extract_scenario

    bundles = {path.name: path for root in roots for path in root.rglob('*.bundle')}
    catalog = Catalog()
    references, _, _ = collect_memory_index(catalog)
    for (character, episode), reference in sorted(references.items()):
        paths = [bundles[name] for name in catalog.bundle_names(reference) if name in bundles]
        if paths:
            tree = extract_scenario(paths, f'MEM_{character[-6:]}_{episode:02d}_JP')
            if tree:
                yield tree


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, nargs='*', help='Directory with unpacked scenario JSON')
    parser.add_argument('--bundles', type=Path, action='append', default=[], help='Local game bundle directory')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--require-complete', action='store_true')
    args = parser.parse_args()
    if not args.source and not args.bundles:
        parser.error('Supply an unpacked source or --bundles directory')
    chapters = Path(__file__).resolve().parents[1] / 'public/assets/memento/memory/chapters'
    matched = set()
    errors = {}
    cues = Counter()
    changed = 0
    for trees in (unpacked_scripts(args.source), cached_scripts(args.bundles) if args.bundles else ()):
        for tree in trees:
            character = f'CHR_{int(tree["CharacterId"]):06d}'
            chapter = chapters / character / f'{int(tree["EpisodeId"]):02d}.json'
            if chapter in matched or not chapter.is_file():
                continue
            data = json.loads(chapter.read_text(encoding='utf-8'))
            previous = data.get('timeline')
            try:
                attach_timeline(data, tree)
            except (KeyError, ValueError) as error:
                errors[chapter] = str(error)
                continue
            matched.add(chapter)
            errors.pop(chapter, None)
            if previous != data['timeline']:
                changed += 1
                if not args.dry_run:
                    temp = chapter.with_suffix('.json.part')
                    temp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
                    temp.replace(chapter)
            for group in tree.get('Chapters') or []:
                for page in group.get('Pages') or []:
                    for key, value in page.items():
                        if isinstance(value, dict) and value.get('IsActive'):
                            cues[(key, value.get('AnimationType', value.get('Type', value.get('Name', ''))))] += 1
    missing = set(chapters.glob('*/*.json')) - matched
    print(f'Matched {len(matched)} chapters, {changed} changed, {len(missing)} without a validated source')
    if missing:
        for chapter in sorted(missing)[:20]:
            print(f'  {chapter.relative_to(chapters)}: {errors.get(chapter, "source unavailable")}')
    for key, count in cues.most_common(45):
        print(count, *key)
    return int(args.require_complete and bool(missing))


if __name__ == '__main__':
    raise SystemExit(main())
