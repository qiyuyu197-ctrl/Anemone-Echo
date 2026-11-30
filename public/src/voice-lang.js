/**
 * Voice language (dub) resolution.
 * ------------------------------------------------------------------
 * MementoMori ships both a Japanese and an English dub for every character
 * line. The player keeps the Japanese clips where they always lived and puts
 * the English ones next to them:
 *
 *   JP home   characters/<CHR>/voice/CV_JP_<n>_Mypage_00x.ogg
 *   US home   characters/<CHR>/voice/CV_US_<n>_Mypage_00x.ogg
 *   JP memory memory/voice/<CHR>/<ep>/<line>.ogg
 *   US memory memory/voice_us/<CHR>/<ep>/<line>.ogg
 *
 * A clip that has no English take falls back to the Japanese one instead of
 * going silent, so a partially imported dub still plays everything.
 */
export const VOICE_LANGS = [
  { id: 'jp', label: '日语原声', short: 'JP', caption: '日本語' },
  { id: 'us', label: '英语配音', short: 'EN', caption: 'English' },
];

export function normalizeVoiceLang(value) {
  return String(value || '').toLowerCase() === 'us' ? 'us' : 'jp';
}

/** 首页语音：日配路径换号得到英配路径。 */
export function mypageVoiceUrl(list, index, lang) {
  if (!Array.isArray(list) || !list.length) return '';
  const at = Math.max(0, Math.min(list.length - 1, Number(index) || 0));
  const jp = list[at];
  if (normalizeVoiceLang(lang) !== 'us') return jp;
  const us = list[at]?.replace('/CV_JP_', '/CV_US_');
  return us || jp;
}

/** 回忆语音：beat.voice 形如 ./voice/<CHR>/<ep>/<line>.ogg。 */
export function memoryVoiceUrl(beatVoice, lang) {
  if (!beatVoice) return '';
  const relative = String(beatVoice).replace(/^\.\//, '');
  const target = normalizeVoiceLang(lang) === 'us'
    ? relative.replace(/^voice\//, 'voice_us/')
    : relative;
  return `/assets/memento/memory/${target}`;
}

/** 语言是否真的导入了素材（bootstrap.voices 由主进程/预览服务器给出）。 */
export function voiceLangAvailable(voices, lang) {
  const id = normalizeVoiceLang(lang);
  if (id === 'jp') return true;
  if (!voices) return false;
  return Boolean(voices.mypage || voices.memory);
}

/** 角色是否真的有这条英配首页语音（缺号时返回 false）。 */
export function characterHasUsVoice(character, index) {
  return Boolean(character?.voicesUs?.[Number(index) || 0]);
}
