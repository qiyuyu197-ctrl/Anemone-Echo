"""Read scene cues separately from the dialogue/audio archive."""
from __future__ import annotations


def number(value):
    return round(float(value or 0), 4)


def point(value):
    return [number(value.get(axis)) for axis in ('x', 'y')]


def caption_cues(page):
    captions = []
    seen = set()
    for slot, text in [('message', page.get('Message') or {}), *enumerate(page.get('Text') or [])]:
        key = text.get('Key')
        if text.get('IsOff'):
            captions.append({'slot': slot, 'off': True})
        elif text.get('IsActive') and key and key not in seen:
            effect = text.get('Effect') or {}
            captions.append({
                'slot': slot, 'line': len(seen), 'start': number(effect.get('StartWait')),
                'time': number(effect.get('Time')), 'effect': int(effect.get('Type') or 0),
            })
            seen.add(key)
    return captions


def build_timeline(tree):
    pages = []
    for chapter in tree.get('Chapters') or []:
        for page in chapter.get('Pages') or []:
            voice = page.get('Voice') or {}
            cue = {'wait': number(page.get('WaitTime')), 'voiceId': int(voice.get('Id') or 0) if voice.get('IsActive') else 0}
            cue['captions'] = caption_cues(page)
            if page.get('IsWaitTap'):
                cue['waitTap'] = True
            entries = []
            for actor in page.get('Live2d') or []:
                if not actor.get('IsActive'):
                    continue
                transform = actor.get('Transform') or {}
                shot = {}
                if transform.get('IsActivePosition'):
                    shot['position'] = point(transform['Position'])
                if transform.get('IsActiveScale'):
                    shot['zoom'] = number(transform['Scale']['x']) / 100
                if transform.get('IsActiveRotation'):
                    shot['rotation'] = number(transform['Rotation']['z'])
                if transform.get('IsActiveMove'):
                    move = transform['Move']
                    shot['move'] = {'offset': point(move['Position']), 'start': number(move.get('WaitTime')), 'time': number(move.get('Time'))}
                if transform.get('IsScaleAnimation'):
                    shot['scaleTo'] = {'zoom': number(transform['ScaleAnimation']['x']) / 100,
                                       'start': number(transform.get('ScaleWaitTime')), 'time': number(transform.get('ScaleTime'))}
                if shot:
                    shot['name'] = (transform.get('Name') or '').strip()
                entry = {}
                if shot:
                    entry['shot'] = shot
                if actor.get('IsActiveAnimation') and actor.get('AnimationType'):
                    entry['animation'] = int(actor['AnimationType'])
                if actor.get('Emotions'):
                    entry['emotions'] = sorted((
                        {'flags': int(emotion.get('EmotionFlags') or 0), 'start': number(emotion.get('StartTime')),
                         'blend': number(emotion.get('BlendTime'))}
                        for emotion in actor['Emotions'] if not emotion.get('IsBlinkOnly')
                    ), key=lambda emotion: emotion['start'])
                if entry:
                    entries.append(entry)
            if entries:
                cue['actors'] = entries
            fade = page.get('Fade') or {}
            if fade.get('IsActive'):
                cue['fade'] = {'type': int(fade.get('Type') or 0), 'time': number(fade.get('Time')),
                               'inMessage': bool(fade.get('InMessage'))}
            bgm = page.get('Bgm') or {}
            if bgm.get('IsActive'):
                cue['bgm'] = {'start': number(bgm.get('StartTime')), 'stop': bool(bgm.get('IsStop')),
                              'from': number(bgm.get('VolumeStartRatio')), 'to': number(bgm.get('VolumeEndRatio')),
                              'delay': number(bgm.get('VolumeFadeWaitTime')), 'time': number(bgm.get('VolumeFadeTime'))}
            animation = page.get('Animation') or {}
            if animation.get('IsActive') and animation.get('AnimationType'):
                cue['animation'] = {
                    'type': int(animation['AnimationType']), 'start': number(animation.get('StartTime')),
                    'blend': number(animation.get('BlendTime')), 'wait': bool(animation.get('IsWait')),
                }
            pages.append(cue)
    return {'version': 1, 'entry': int(tree.get('MemoryInOutType') or 0), 'bgm': tree.get('MemoryInBgm') or '', 'pages': pages}


def attach_timeline(chapter, tree):
    timeline = build_timeline(tree)
    pages = timeline['pages']
    if (chapter['characterId'] != f'CHR_{int(tree.get("CharacterId") or 0):06d}'
            or chapter['episode'] != int(tree.get('EpisodeId') or 0)
            or chapter['pageCount'] != len(pages)):
        raise ValueError('Timeline source does not match chapter identity or page count')
    previous = -1
    for beat in chapter['beats']:
        index = beat['sourcePage']
        if not previous < index < len(pages) or int(beat.get('voiceId') or 0) != pages[index]['voiceId']:
            raise ValueError(f'Timeline voice/page mismatch at {index}')
        previous = index
    chapter['timeline'] = timeline
    return chapter
