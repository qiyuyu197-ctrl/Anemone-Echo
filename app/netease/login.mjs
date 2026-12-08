/*
 * Anemone Echo port of LUCKY KOI's server-lib/netease-login.mjs.
 * Only the relative imports changed; service.mjs always passes
 * { role: 'owner' } so the site-auth / member gate described below is bypassed
 * for this single-user local app.
 */
/**
 * netease-login.mjs — 网易云扫码登录：会话、绑定、个人数据
 * ==================================================================
 * 这个文件回答一个问题：**在网页上，把"你的网易云账号"安全地接进来，需要哪几件事？**
 *
 * Folia（Electron 桌面端）的做法是：本机拉起一个本地 API 服务，cookie 存在本机磁盘，
 * 渲染进程通过 localhost 调它。网页端没有"本机"这层信任，所以每个决定都要重做：
 *
 *   1. **谁来登**：必须先有本站身份（Auth0）。网易云的 cookie 是**凭据**，
 *      不能匿名谁都能绑，否则服务器就成了公共代理。默认只允许站长绑（见 neteaseLoginConfig）。
 *   2. **cookie 存哪**：服务端，按本站 sub 分文件/blob。**永远不回给浏览器** ——
 *      前端只拿到昵称、头像、uid 这些展示用的字段。
 *   3. **存的时候加密吗**：加密。AES-256-GCM，密钥优先取 `FT_COOKIE_KEY`，
 *      没配就在存储里生成一把随机密钥（`netease-meta/secret`）。
 *      说实话：密钥和密文放在同一个 store 里，防的是"备份/截图/日志泄露"，
 *      不防"整个存储被拿走"。这一点写在 README 里，不装。
 *   4. **怎么防止别人抢走别人的扫码结果**：二维码的 key 是服务端发给"这个 sub"的，
 *      轮询时必须带回一个 HMAC 签名的 state，里面钉死 sub + deviceId + key + 过期时间。
 *      （攻击者要伪造 state，得先拿到签名密钥 —— 所以 FT_COOKIE_KEY 建议配。）
 *   5. **失败了说得清吗**：所有失败都带网易云的业务码和一句人话。800/801/802/803
 *      是扫码的四个正常状态，不是错误；8821 是风控；连接重置是网络。
 *      Folia 花了四个文件（diagnostics / identity / startup / backend）解决"扫码失败
 *      但看不出原因"，这里压缩成一个事件环 + 明确的状态机。
 *
 * 不做什么（和 README 的能力边界保持一致）：
 *   · 不拿登录态去取 VIP 音频流。登录只解锁"属于你的数据"（歌单 / 喜欢 / 推荐），
 *     播放仍然走原来那条匿名可用的同源直放链路。
 *   · 不上报播放记录（scrobble）。那需要另一个接口族，且写进别人账号的操作应该单独讨论。
 */

import crypto from 'node:crypto';
import {
  createIdentity,
  eapiRequest,
  fetchXeapiPublicKey,
  generateDeviceId,
  NeteaseError,
  weapiRequest,
  xeapiRequest,
} from './eapi.mjs';
import { qrSvg } from './qr.mjs';

/*
 * 搬运说明（LUCKY KOI 独立应用）：
 * 这个文件是从 fish-temple 根目录原样搬进 lucky-koi/server-lib/ 的，只改了一处相对路径：
 *   · netease-eapi.mjs 仍然留在 lucky-koi 根目录（server.mjs 也 import 它），
 *     所以这里写成 '../netease-eapi.mjs' —— 必须指向**同一个文件**，
 *     否则会加载出两份模块实例，NeteaseError 的 instanceof 和内部缓存都会对不上。
 *   · netease-qr.mjs 一起搬进了 server-lib/，相对路径保持 './netease-qr.mjs'。
 */

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

/** 扫码有效期。网易云那边大约 3 分钟就回收 key，我们按 180 秒算，宁短勿长。 */
const QR_TTL_MS = 180 * 1000;

/** 绑定关系里只留这几个 cookie：够用于后续 eapi 请求，不多存一个字节。 */
const KEEP_COOKIES = ['MUSIC_U', '__csrf', 'MUSIC_A', 'NMTID', '__remember_me'];

const SECRET_COLLECTION = 'netease-meta';
const SECRET_ID = 'secret';
const BIND_COLLECTION = 'netease-auth';

/**
 * 登录开关。
 *   NETEASE_LOGIN=off     完全关闭
 *   NETEASE_LOGIN=owner   只有站长能绑
 *   NETEASE_LOGIN=members 所有已登录的站内账号都能绑（**默认**）
 *
 * 默认 members 是站主 2026-11-09 的明确要求：「开放给所有人登录」。
 * 每个人扫码后凭据只存在**他自己**的 sub 下（`netease-auth/<sub哈希>`），
 * 播放时服务端也只查请求者本人的绑定，不会把谁的会员借给别人。
 * 风险提示仍然在绑定面板里显示（第三方登录可能触发网易云风控）。
 * 想让网页版只留给自己，把环境变量设成 `NETEASE_LOGIN=owner` 即可。
 */
export function neteaseLoginConfig() {
  const raw = String(process.env.NETEASE_LOGIN ?? '').trim().toLowerCase();
  const mode = raw === 'off' ? 'off' : raw === 'owner' ? 'owner' : 'members';
  return {
    enabled: mode !== 'off',
    mode,
    // 前端要照这个文案显示风险提示，所以放在服务端统一出
    riskNotice: '这是第三方登录：扫码后本站会替你保管一个网易云登录凭据。'
      + '据公开反馈，第三方客户端登录有可能被网易云判定为异常（如临时冻结），'
      + '介意的话请用小号，或不要开启。',
    qrTtlMs: QR_TTL_MS,
  };
}

/** 这个身份能不能用网易云登录（role 来自 auth.mjs；本机免登录时是 owner）。 */
export function canUseNeteaseLogin(user, cfg = neteaseLoginConfig()) {
  if (!cfg.enabled) return { ok: false, status: 501, error: '网易云登录没有开启（NETEASE_LOGIN=off）' };
  if (cfg.mode === 'members') return { ok: true };
  if (user?.role === 'owner') return { ok: true };
  return { ok: false, status: 403, error: '网页版网易云登录当前只对站长开放（NETEASE_LOGIN=owner）' };
}

/* ------------------------------------------------------------------ */
/* 密钥：签名 + cookie 加密                                            */
/* ------------------------------------------------------------------ */

let secretCache = null;

/**
 * 拿两把密钥：一把签 state，一把加密 cookie。
 * 优先用环境变量（多实例/多函数实例部署时唯一正确的做法）；
 * 没配就生成一次存进 store —— 单实例够用，但每个函数实例冷启动都可能读到不同值，
 * 所以线上强烈建议配 FT_COOKIE_KEY。
 */
export async function getSecrets(store) {
  if (secretCache) return secretCache;

  const envKey = String(process.env.FT_COOKIE_KEY || '').trim();
  if (envKey) {
    secretCache = {
      source: 'env',
      signKey: crypto.createHash('sha256').update(`sign:${envKey}`).digest(),
      cookieKey: crypto.createHash('sha256').update(`cookie:${envKey}`).digest(),
    };
    return secretCache;
  }

  let doc = await store.readItem(SECRET_COLLECTION, SECRET_ID).catch(() => null);
  if (!doc?.cookieKey || !doc?.signKey) {
    doc = {
      v: 1,
      signKey: crypto.randomBytes(32).toString('base64'),
      cookieKey: crypto.randomBytes(32).toString('base64'),
      createdAt: new Date().toISOString(),
    };
    await store.writeItem(SECRET_COLLECTION, SECRET_ID, doc).catch(() => null);
  }
  secretCache = {
    source: doc?.signKey ? 'store' : 'ephemeral',
    signKey: doc?.signKey ? Buffer.from(doc.signKey, 'base64') : crypto.randomBytes(32),
    cookieKey: doc?.cookieKey ? Buffer.from(doc.cookieKey, 'base64') : crypto.randomBytes(32),
  };
  return secretCache;
}

/** 自检要能重复跑，所以给一个复位入口（生产代码不会调它）。 */
export function _resetSecretCache() {
  secretCache = null;
}

/** 同上：只给自检用，让"换一个 store"能重新走一遍持久化。 */
export function _resetDeviceCache() {
  deviceCache = '';
  deviceProfileCache = null;
  anonCache = null;
}

/* ------------------------------------------------------------------ */
/* state：把 sub / deviceId / key / 过期时间 钉在一起                   */
/* ------------------------------------------------------------------ */

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/**
 * 通用的「签名 + 过期」token。
 * 扫码状态和云盘音频地址都用它，但两者的校验强度不一样：
 *   · 扫码状态必须带 sub / dev / key（少了就没法把这一轮钉住）；
 *   · 音频地址只要 sub / id（dev 是设备指纹，跟一次播放无关）。
 * 之前图省事让音频复用了 verifyState，结果它按"扫码状态"检查 dev/key，
 * 云盘音频一律被 400 拒掉 —— 这个坑就是在这里踩的。
 */
function signToken(secret, payload) {
  const body = b64u(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', secret.signKey).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verifyToken(secret, token, { label = '状态', expired = '已过期，请重新生成' } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) throw new NeteaseError(`${label}格式不对，${expired}`, { status: 400 });
  const [body, mac] = parts;
  const want = crypto.createHmac('sha256', secret.signKey).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new NeteaseError(`${label}校验失败（可能被改过），${expired}`, { status: 400 });
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch {
    throw new NeteaseError(`${label}解析失败，${expired}`, { status: 400 });
  }
  if (Number(payload?.exp) < Date.now()) throw new NeteaseError(`${label}${expired}`, { status: 400 });
  return payload;
}

const signState = (secret, payload) => signToken(secret, payload);

/** 扫码状态：比通用 token 多查三个字段（这一轮必须钉死 sub / 设备 / key）。 */
function verifyState(secret, token) {
  const payload = verifyToken(secret, token, { label: '扫码状态', expired: '请重新生成二维码' });
  if (!payload?.sub || !payload?.dev || !payload?.key) {
    throw new NeteaseError('扫码状态不完整，请重新生成二维码', { status: 400 });
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/* cookie 加解密                                                       */
/* ------------------------------------------------------------------ */

function encryptCookie(secret, cookie) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret.cookieKey, iv);
  const plain = Buffer.from(JSON.stringify(cookie), 'utf8');
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

function decryptCookie(secret, payload) {
  const parts = String(payload || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('不是 v1 密文');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', secret.cookieKey, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

/* ------------------------------------------------------------------ */
/* 绑定关系（每个本站账号一份）                                          */
/* ------------------------------------------------------------------ */

/** Auth0 的 sub 带 `|`，不能直接当文件名/Blob key。和 server.mjs 的 userKey 同一规则。 */
function subKey(sub) {
  return crypto.createHash('sha1').update(String(sub)).digest('hex').slice(0, 32);
}

function normalizeCookie(cookie) {
  const out = {};
  for (const name of KEEP_COOKIES) {
    if (cookie?.[name]) out[name] = String(cookie[name]);
  }
  return out;
}

/** 读绑定。返回 null 表示没绑 / 解不开（密钥换了）。 */
export async function readBinding(store, sub) {
  const doc = await store.readItem(BIND_COLLECTION, subKey(sub)).catch(() => null);
  if (!doc || doc.sub !== sub) return null;
  const secret = await getSecrets(store);
  let cookie;
  try {
    cookie = doc.encrypted ? decryptCookie(secret, doc.cookie) : doc.cookie;
  } catch {
    return null;
  }
  if (!cookie?.MUSIC_U) return null;
  return { ...doc, cookie };
}

export async function writeBinding(store, sub, { cookie, profile }) {
  const secret = await getSecrets(store);
  const now = new Date().toISOString();
  const prev = await store.readItem(BIND_COLLECTION, subKey(sub)).catch(() => null);
  const doc = {
    key: subKey(sub),
    sub,
    uid: String(profile?.uid || ''),
    nickname: String(profile?.nickname || ''),
    avatarUrl: String(profile?.avatarUrl || ''),
    vipType: Number(profile?.vipType) || 0,
    cookie: encryptCookie(secret, normalizeCookie(cookie)),
    encrypted: true,
    boundAt: prev?.boundAt || now,
    updatedAt: now,
  };
  await store.writeItem(BIND_COLLECTION, subKey(sub), doc);
  return doc;
}

export async function clearBinding(store, sub) {
  await store.removeItem(BIND_COLLECTION, subKey(sub)).catch(() => {});
}

/** 前端要的"绑定状态"，**不含 cookie**。 */
export function publicBinding(doc) {
  if (!doc) return null;
  return {
    uid: doc.uid,
    nickname: doc.nickname,
    avatarUrl: doc.avatarUrl,
    vipType: doc.vipType,
    boundAt: doc.boundAt,
    updatedAt: doc.updatedAt,
  };
}

/* ------------------------------------------------------------------ */
/* 备用通道：粘贴 MUSIC_U（扫码被风控拦掉时用）                          */
/* ------------------------------------------------------------------ */

/**
 * 解析用户粘进来的凭据。三种形态都认：
 *   · 整段 `MUSIC_U=xxx; __csrf=yyy; NMTID=zzz`
 *   · 只有一行 `MUSIC_U=xxx`
 *   · 只粘了值（一长串，没有等号）
 * 多粘的字段会被 normalizeCookie 的白名单过滤掉，不会多存。
 */
export function parseCookieInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  const out = {};
  for (const part of text.split(/[;\n\r\t]+/)) {
    const item = part.trim().replace(/^["']|["']$/g, '');
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq > 0) {
      const name = item.slice(0, eq).trim();
      const value = item.slice(eq + 1).trim();
      if (name && value) out[name] = value;
    } else if (!out.MUSIC_U && /^[A-Za-z0-9+/=_-]{20,}$/.test(item)) {
      // 只复制了值：长度和字符集够像 session 才收，避免把一句中文当凭据
      out.MUSIC_U = item;
    }
  }
  return out;
}

/**
 * 用粘贴的 MUSIC_U 建立绑定。
 *
 * 什么时候用：手机扫码时网易云回「检测到当前设备环境异常 / 本次操作已拦截」。
 * 那是它自己的风控，不是密钥错了 —— 换一条不经过"扫码确认"的路。
 *
 * 代价必须说清楚：MUSIC_U 等同于**完整登录态**，比扫码拿到的会话更敏感。
 * 所以这里先拿它去问一次「我是谁」：问得到才存，问不到直接拒绝，不存垃圾凭据。
 */
export async function bindByCookie(store, sub, raw) {
  const parsed = parseCookieInput(raw);
  if (!parsed.MUSIC_U) {
    throw new NeteaseError('没找到 MUSIC_U：请复制 `MUSIC_U=…` 那一整行（或只复制等号后面的值）', { status: 400 });
  }
  if (parsed.MUSIC_U.length < 20) {
    throw new NeteaseError('MUSIC_U 看起来不完整（太短），请重新复制', { status: 400 });
  }

  const identity = await identityFor(store, parsed);
  const startedAt = Date.now();
  let profile = null;
  try {
    profile = await fetchProfile(identity);
  } catch (err) {
    record('cookie-bind', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message, sub });
    throw new NeteaseError(`验证这个凭据时出错：${err.message}`, { code: err.code, status: 502 });
  }
  if (!profile) {
    record('cookie-bind', { ok: false, code: 401, ms: Date.now() - startedAt, message: '凭据无效或已过期', sub });
    throw new NeteaseError('这个 MUSIC_U 无效或已过期（网易云没有返回账号信息），请重新复制一个', { status: 401 });
  }

  const doc = await writeBinding(store, sub, { cookie: parsed, profile });
  record('cookie-bind', { ok: true, code: 200, ms: Date.now() - startedAt, message: `已绑定 ${profile.nickname}`, sub });
  return { profile, binding: publicBinding(doc) };
}

/* ------------------------------------------------------------------ */
/* 手机号 / 密码 / 短信验证码登录                                        */
/* ------------------------------------------------------------------ */
/*
 * 为什么必须补这条路：扫码登录要求"另一台设备上的网易云 App 来扫"。
 * 手机上（尤其是只有一台手机时）用户既扫不了自己屏幕上的码，也不能保证
 * 旁边还有第二台设备 —— 所以移动端必须能像官方客户端一样，直接用
 * 手机号 + 短信验证码 / 账号 + 密码登录。
 *
 * 协议对齐 Lazer 的网易云 Lua 插件（lazer.netease 1.3.4 · ncm/account.lua）：
 *   · 手机号密码  POST /weapi/w/login/cellphone  { type:'1', https:'true', phone, countrycode:'86',
 *                                                remember:'true', password: md5(pwd), secureCaptcha:'' }
 *   · 邮箱/用户名  POST /weapi/w/login            { type:0, https:'true', username, password: md5(pwd),
 *                                                rememberLogin:'true' }
 *   · 短信验证码  POST /weapi/w/login/cellphone  { …, captcha, secureCaptcha }
 *   · 发送验证码  POST /weapi/sms/captcha/sent   { ctcode:'86', secrete:'music_middleuser_pclogin', cellphone }
 *   · 登录成功后网易云用 set-cookie 下发 MUSIC_U / __csrf / NMTID，和扫码确认是同一种凭据，
 *     所以后面写绑定、校验 profile、解析音频档位全部复用现有逻辑。
 *
 * 失败的登录绝不能动已经存在的绑定：这里是"先拿新 cookie 验 profile，验过才 writeBinding"，
 * 失败路径一个字节都不写盘。
 */

/** 去掉 +86 / 空格 / 中划线等格式字符；不是纯号码就返回空串。 */
export function normalizePhoneNumber(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  if (!/^[\d+\-\s()]+$/.test(raw)) return '';   // 邮箱 / 用户名交给另一条路
  let digits = raw.replace(/[^\d]/g, '');
  if (digits.length > 11 && digits.startsWith('86')) digits = digits.slice(2);
  return /^1\d{10}$/.test(digits) ? digits : '';
}

const LOGIN_CODE_TEXT = {
  400: '手机号格式不对，请检查国家码和号码',
  501: '这个账号还没有注册过网易云音乐（邮箱 / 用户名不存在）',
  502: '账号或密码不对；如果用短信登录，请确认验证码没有过期',
  503: '今天的短信验证码发得太多了，请明天再试或改用密码登录',
  509: '操作太频繁，网易云暂时拦住了，请等几分钟再试',
  8821: '网易云判定这次登录有风险（8821），请稍后再试或改用 Cookie 登录',
};

function loginErrorText(body) {
  const code = Number(body?.code);
  const upstream = String(body?.message || body?.msg || '').trim();
  // 上游给的「账号或密码错误」已经是一句人话，优先用它；否则用我们自己的对照表
  if (upstream && !/error|fail/i.test(upstream)) return upstream;
  return LOGIN_CODE_TEXT[code] || upstream || `登录失败（code ${code || '?'}）`;
}

function md5Hex(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex');
}

/**
 * 登录成功后的公共收尾：合并 set-cookie → 确认 profile → 写绑定。
 * 注意把这次请求身份里的 __csrf / NMTID / 设备字段一起保留，否则后续 eapi 请求
 * 会被当成"另一台设备"（扫码链路在这件事上踩过坑，见 startQrLogin 的 NMTID 注释）。
 */
async function adoptLogin(store, sub, identity, res, via) {
  const body = res.body || {};
  const code = Number(body.code);
  if (code !== 200) {
    const status = code === 503 ? 429 : (code === 8821 ? 429 : 400);
    throw new NeteaseError(loginErrorText(body), { code, status });
  }
  const cookie = normalizeCookie({ ...(identity?.cookie || {}), ...(res.cookie || {}) });
  if (!cookie.MUSIC_U) {
    throw new NeteaseError('网易云说登录成功，但没有下发 MUSIC_U（登录凭据）。可以改用「Cookie 登录」粘贴 MUSIC_U', { code: 502, status: 502 });
  }

  let profile = null;
  try {
    profile = await fetchProfile(await identityFor(store, cookie));
  } catch { /* 读不到就当未知账号，绑定照样写入，界面会提示重新登录 */ }
  if (!profile) profile = { uid: '', nickname: '（未读到昵称）', avatarUrl: '', vipType: 0 };

  const doc = await writeBinding(store, sub, { cookie, profile });
  record(via, { ok: true, code, message: `已绑定 ${profile.nickname || profile.uid}`, sub });
  return { profile, binding: publicBinding(doc), via };
}

/** 发短信验证码（主叫是网易云，不是你电脑）。返回 { ok, phone, code }。 */
export async function sendLoginCaptcha(store, { phone } = {}) {
  const number = normalizePhoneNumber(phone);
  if (!number) throw new NeteaseError('手机号格式不对：请填 11 位大陆手机号（可带 +86）', { status: 400 });
  const startedAt = Date.now();
  const identity = await identityFor(store);
  let res;
  try {
    res = await weapiRequest('/api/sms/captcha/sent', {
      ctcode: '86',
      // api-enhanced 的 captcha_sent 就是这么写的：少了 secrete 上游会回「参数错误」
      secrete: 'music_middleuser_pclogin',
      cellphone: number,
    }, identity);
  } catch (err) {
    record('sms-sent', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message });
    throw new NeteaseError(`发送验证码失败：${err.message}`, { code: err.code, status: 502 });
  }
  const code = Number(res.body?.code);
  if (code !== 200) {
    const text = loginErrorText(res.body);
    record('sms-sent', { ok: false, code, ms: Date.now() - startedAt, message: text });
    throw new NeteaseError(text, { code, status: code === 503 ? 429 : 400 });
  }
  record('sms-sent', { ok: true, code, ms: Date.now() - startedAt, message: `验证码已发送 ${number.slice(0, 3)}****${number.slice(-2)}` });
  return { ok: true, phone: number, code };
}

/** 账号 + 密码登录（手机号走 cellphone，邮箱 / 用户名走 /api/w/login）。 */
export async function loginWithPassword(store, sub, { account, password } = {}) {
  const identifier = String(account ?? '').trim();
  const secret = String(password ?? '');
  if (!identifier) throw new NeteaseError('请填手机号或邮箱', { status: 400 });
  if (!secret) throw new NeteaseError('请填密码', { status: 400 });

  const phone = normalizePhoneNumber(identifier);
  const isEmail = identifier.includes('@');
  if (!phone && !isEmail) {
    throw new NeteaseError('这个账号既不是 11 位手机号，也不像邮箱；网易云只支持这两种密码登录方式', { status: 400 });
  }

  const identity = await identityFor(store);
  const startedAt = Date.now();
  const path = phone ? '/api/w/login/cellphone' : '/api/w/login';
  const payload = phone
    ? { type: '1', https: 'true', phone, countrycode: '86', remember: 'true', password: md5Hex(secret), secureCaptcha: '' }
    : { type: 0, https: 'true', username: identifier, password: md5Hex(secret), rememberLogin: 'true' };
  let res;
  try {
    res = await weapiRequest(path, payload, identity);
  } catch (err) {
    record('login-password', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message, sub });
    throw new NeteaseError(`登录失败：${err.message}`, { code: err.code, status: 502 });
  }
  const adopted = await adoptLogin(store, sub, identity, res, 'login-password');
  return adopted;
}

/** 手机号 + 短信验证码登录（单手机最顺的路）。 */
export async function loginWithCaptcha(store, sub, { phone, captcha, secureCaptcha } = {}) {
  const number = normalizePhoneNumber(phone);
  const code = String(captcha ?? '').trim();
  if (!number) throw new NeteaseError('手机号格式不对：请填 11 位大陆手机号（可带 +86）', { status: 400 });
  if (!code) throw new NeteaseError('请填短信验证码', { status: 400 });

  const identity = await identityFor(store);
  const startedAt = Date.now();
  let res;
  try {
    res = await weapiRequest('/api/w/login/cellphone', {
      type: '1', https: 'true', phone: number, countrycode: '86', remember: 'true',
      captcha: code, secureCaptcha: String(secureCaptcha ?? '').trim(),
    }, identity);
  } catch (err) {
    record('login-captcha', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message, sub });
    throw new NeteaseError(`登录失败：${err.message}`, { code: err.code, status: 502 });
  }
  return adoptLogin(store, sub, identity, res, 'login-captcha');
}

/* ------------------------------------------------------------------ */
/* 事件环：扫码这条链路上发生了什么                                      */
/* ------------------------------------------------------------------ */

const EVENTS_MAX = 40;
const events = [];

function record(step, { ok = true, code = 0, ms = 0, message = '', sub = '' } = {}) {
  events.push({
    at: new Date().toISOString(),
    step,
    ok,
    code,
    ms,
    message: String(message || '').slice(0, 200),
    // 只记 sub 的短指纹：报告要能贴给别人看，不能带身份原文
    who: sub ? subKey(sub).slice(0, 8) : '',
  });
  if (events.length > EVENTS_MAX) events.splice(0, events.length - EVENTS_MAX);
}

export function recentEvents() {
  return events.slice(-EVENTS_MAX);
}

/* ------------------------------------------------------------------ */
/* 设备身份（必须稳定，别每次扫码都换）                                   */
/* ------------------------------------------------------------------ */

const DEVICE_ID_RE = /^[0-9A-F]{52}$/;
const DEVICE_COLLECTION = 'netease-meta';
const DEVICE_ID = 'device';

/** 同一账号两次生成二维码的最小间隔：手快连点会被网易云当成异常操作。 */
const QR_COOLDOWN_MS = 8000;
const qrCooldown = new Map();

let deviceCache = '';
let deviceProfileCache = null;

/**
 * 取这台"设备"的档案：deviceId + 上游那套身份 cookie（`_ntes_nuid` / `_ntes_nnid` / `WNMCID`）。
 *
 * ⚠️ 这一条是 2026-10-25 踩坑后补上的，值得记住为什么：
 * 最初每次点「扫码登录」都 `generateDeviceId()` 一个新的。官方客户端是**一台设备一个固定 ID**，
 * 而我们在几分钟内从同一个出口 IP 冒出了四五个"新设备"去要登录二维码 —— 手机确认时
 * 网易云直接拦了（「检测到当前设备环境异常」）。Folia 的做法是全局复用一个 deviceId、
 * 只在扫码请求被连接重置时才轮换；这里学的是"稳定"，不是"每次换"。
 *
 * 身份 cookie 也要一起稳定：上游每个请求都带 `_ntes_nuid` / `_ntes_nnid` / `WNMCID`，
 * 它们和 deviceId 一起构成"这台设备"。每次重生成等于又换了一台机器。
 */
export async function getDeviceProfile(store) {
  if (deviceProfileCache) return deviceProfileCache;
  const doc = await store.readItem(DEVICE_COLLECTION, DEVICE_ID).catch(() => null);
  const deviceId = doc?.deviceId && DEVICE_ID_RE.test(doc.deviceId) ? doc.deviceId : generateDeviceId();
  const nuid = /^[0-9a-f]{64}$/.test(doc?._ntes_nuid || '') ? doc._ntes_nuid : crypto.randomBytes(32).toString('hex');
  const nnid = doc?._ntes_nnid || `${nuid},${Date.now()}`;
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const wnmcid = doc?.WNMCID || `${[...crypto.randomBytes(6)].map((b) => letters[b % 26]).join('')}.${Date.now()}.01.0`;
  const next = {
    deviceId,
    _ntes_nuid: nuid,
    _ntes_nnid: nnid,
    WNMCID: wnmcid,
    createdAt: doc?.createdAt || new Date().toISOString(),
  };
  if (!doc || doc.deviceId !== deviceId || doc._ntes_nuid !== nuid || doc._ntes_nnid !== nnid || doc.WNMCID !== wnmcid) {
    await store.writeItem(DEVICE_COLLECTION, DEVICE_ID, next).catch(() => null);
  }
  deviceProfileCache = next;
  deviceCache = deviceId;
  return next;
}

export async function getDeviceId(store) {
  if (deviceCache) return deviceCache;
  return (await getDeviceProfile(store)).deviceId;
}

/* ------------------------------------------------------------------ */
/* 匿名账号：拿 MUSIC_A                                                */
/* ------------------------------------------------------------------ */

const ANON_ID = 'anonymous';
const ANON_TTL_MS = 300 * 24 * 60 * 60 * 1000;   // 匿名 token 按年算，过期就重注册
const XEAPI_KEY_ID = 'xeapi-key';
const XEAPI_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let anonCache = null;

/** 官方客户端注册匿名账号时的 username：base64(deviceId + " " + base64(md5(xor(deviceId, key))))。 */
function encodeAnonymousUsername(deviceId) {
  const XOR_KEY = '3go8&$8*3*3h0k(2)2';
  let xored = '';
  for (let i = 0; i < deviceId.length; i += 1) {
    xored += String.fromCharCode(deviceId.charCodeAt(i) ^ XOR_KEY.charCodeAt(i % XOR_KEY.length));
  }
  const digest = crypto.createHash('md5').update(Buffer.from(xored, 'utf8')).digest();
  return Buffer.from(`${deviceId} ${digest.toString('base64')}`, 'utf8').toString('base64');
}

/** 拿（并缓存）xeapi 的服务端公钥。 */
async function getXeapiKey(store, deviceId) {
  const doc = await store.readItem(DEVICE_COLLECTION, XEAPI_KEY_ID).catch(() => null);
  const fresh = doc?.publicKey
    && Date.now() - Number(doc.fetchedAt || 0) < XEAPI_KEY_TTL_MS
    && Number(doc.nextUpdateTime || 0) > Date.now();
  if (fresh) return doc;
  const key = await fetchXeapiPublicKey(deviceId, { currentKeyVersion: doc?.version || '' });
  await store.writeItem(DEVICE_COLLECTION, XEAPI_KEY_ID, { ...key, fetchedAt: Date.now() }).catch(() => null);
  return key;
}

/**
 * 注册/复用匿名账号，返回 MUSIC_A。
 * 失败不抛：匿名 token 是"锦上添花"，没有它也要能扫码（Folia 首次启动同样可能没有）。
 *
 * 失败后会安静 10 分钟：实测同一个出口 IP 连续注册几次之后，网易云会直接回
 * `{"code":400}`（换 deviceId、换身份 cookie 都一样，说明是按 IP 节流）。
 * 这时候继续重试只会更像机器人，所以记下失败时间，冷却期内直接用"没有 MUSIC_A"的身份。
 */
const ANON_FAIL_COOLDOWN_MS = 10 * 60 * 1000;

export async function getAnonymousToken(store) {
  if (anonCache?.token) return anonCache.token;
  if (anonCache && anonCache.until > Date.now()) return '';
  const profile = await getDeviceProfile(store);
  const doc = await store.readItem(DEVICE_COLLECTION, ANON_ID).catch(() => null);
  if (doc?.token && doc.deviceId === profile.deviceId && Date.now() - Number(doc.at || 0) < ANON_TTL_MS) {
    anonCache = doc;
    return doc.token;
  }
  if (doc?.failedAt && Date.now() - Number(doc.failedAt) < ANON_FAIL_COOLDOWN_MS) {
    anonCache = { token: '', until: Number(doc.failedAt) + ANON_FAIL_COOLDOWN_MS };
    return '';
  }

  const startedAt = Date.now();
  try {
    const key = await getXeapiKey(store, profile.deviceId);
    const identity = createIdentity({
      deviceId: profile.deviceId,
      profile: 'android',          // 上游注册匿名账号走的是 Android 画像
      cookie: {
        _ntes_nuid: profile._ntes_nuid,
        _ntes_nnid: profile._ntes_nnid,
        WNMCID: profile.WNMCID,
      },
    });
    const res = await xeapiRequest(
      '/api/register/anonimous',
      { username: encodeAnonymousUsername(profile.deviceId) },
      identity,
      key,
    );
    const code = Number(res.body?.code);
    const token = String(res.cookie?.MUSIC_A || '');
    if (code !== 200 || !token) {
      record('anonymous', { ok: false, code, ms: Date.now() - startedAt, message: `注册匿名账号失败（code ${code}）` });
      await store.writeItem(DEVICE_COLLECTION, ANON_ID, { failedAt: Date.now(), code }).catch(() => null);
      anonCache = { token: '', until: Date.now() + ANON_FAIL_COOLDOWN_MS };
      return '';
    }
    const docNext = { token, deviceId: profile.deviceId, userId: String(res.body?.userId || ''), at: Date.now() };
    await store.writeItem(DEVICE_COLLECTION, ANON_ID, docNext).catch(() => null);
    anonCache = docNext;
    record('anonymous', { ok: true, code, ms: Date.now() - startedAt, message: `匿名账号 uid=${docNext.userId}` });
    return token;
  } catch (err) {
    record('anonymous', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message });
    anonCache = { token: '', until: Date.now() + ANON_FAIL_COOLDOWN_MS };
    return '';
  }
}

/**
 * 造一个"官方客户端会发出来的那种"身份：稳定 deviceId + 身份 cookie + 匿名 token。
 * 有 MUSIC_U 就不加 MUSIC_A（上游也是这么判断的）。
 */
export async function identityFor(store, cookie = {}) {
  const profile = await getDeviceProfile(store);
  const merged = {
    _ntes_nuid: profile._ntes_nuid,
    _ntes_nnid: profile._ntes_nnid,
    WNMCID: profile.WNMCID,
    ...cookie,
  };
  if (!merged.MUSIC_U && !merged.MUSIC_A) {
    const token = await getAnonymousToken(store).catch(() => '');
    if (token) merged.MUSIC_A = token;
  }
  return createIdentity({ deviceId: profile.deviceId, cookie: merged });
}

/* ------------------------------------------------------------------ */
/* 扫码：开始                                                          */
/* ------------------------------------------------------------------ */

/**
 * 生成一把新的扫码 key，并把二维码直接渲染成 SVG 返回。
 *
 * 注意：**不落任何服务端状态**。网易云自己记得这把 key，我们靠 state 里的签名
 * 把 sub / deviceId / key 串起来 —— 这样 Netlify 那种"每次请求可能落在不同实例"
 * 的部署也能正常工作（不需要共享内存，也不需要为每次扫码写一次 Blobs）。
 */
export async function startQrLogin({ sub, store }) {
  const cfg = neteaseLoginConfig();
  if (!cfg.enabled) throw new NeteaseError('网易云登录已关闭');

  const startedAt = Date.now();
  const since = Date.now() - (qrCooldown.get(sub) || 0);
  if (since < QR_COOLDOWN_MS) {
    throw new NeteaseError(
      `刚生成过一个二维码，${Math.ceil((QR_COOLDOWN_MS - since) / 1000)} 秒后再试（频繁要码会被风控）`,
      { status: 429 },
    );
  }
  qrCooldown.set(sub, Date.now());

  // 固定的设备身份 + 身份 cookie + 匿名 token：让网易云看到的始终是"同一台装过 App 的设备"
  const identity = await identityFor(store);

  let res;
  try {
    res = await eapiRequest('/api/login/qrcode/unikey', { type: 3 }, identity);
  } catch (err) {
    record('unikey', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message, sub });
    throw err;
  }

  const code = Number(res.body?.code);
  if (code !== 200 || !res.body?.unikey) {
    const message = res.body?.message || res.body?.msg || `网易云没有给出扫码 key（code ${code || '?'}）`;
    record('unikey', { ok: false, code, ms: Date.now() - startedAt, message, sub });
    throw new NeteaseError(message, { code, status: 502, body: res.body });
  }

  const key = String(res.body.unikey);
  const qrUrl = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
  const secret = await getSecrets(store);
  // 要码这一次网易云会下发 NMTID（设备指纹的一部分）。官方客户端之后每个请求都带着它，
  // 我们把它钉进 state，轮到 check 时再带回去 —— 少这一项，同一次扫码前后就像两台设备。
  const nmtid = String(res.cookie?.NMTID || '').trim();
  const state = signState(secret, {
    sub,
    dev: identity.deviceId,
    key,
    exp: Date.now() + QR_TTL_MS,
    ...(nmtid ? { nmtid } : {}),
  });

  record('unikey', { ok: true, code, ms: Date.now() - startedAt, sub });

  return {
    key,
    state,
    qrUrl,
    // 二维码内容就是上面这个 URL：用网易云 App 扫，App 会去打它自己的登录确认
    qrSvg: qrSvg(qrUrl, { size: 240, margin: 3, ecl: 'L', label: '网易云扫码登录' }),
    expiresIn: Math.floor(QR_TTL_MS / 1000),
    deviceId: identity.deviceId.slice(0, 8) + '…', // 只回显前 8 位，够排查，不足以当凭据
  };
}

/* ------------------------------------------------------------------ */
/* 扫码：轮询                                                          */
/* ------------------------------------------------------------------ */

const QR_STATES = {
  800: { status: 'expired', message: '二维码已过期，请重新生成' },
  801: { status: 'waiting', message: '等待扫码' },
  802: { status: 'scanned', message: '已扫码，请在手机上点「确认登录」' },
  803: { status: 'confirmed', message: '登录成功' },
};

/**
 * 轮询一次。
 *
 * 返回的 `status` 是给界面用的状态机，**不是** HTTP 状态：
 *   waiting / scanned / confirmed / expired / network / error
 * 只有 confirmed 才会写绑定。
 */
export async function checkQrLogin({ sub, key, state, store }) {
  const startedAt = Date.now();
  const secret = await getSecrets(store);
  const payload = verifyState(secret, state);
  if (payload.sub !== sub) throw new NeteaseError('这个二维码不是发给你的，请重新生成');
  if (payload.key !== key) throw new NeteaseError('二维码 key 与状态不匹配，请重新生成');

  const profile = await getDeviceProfile(store);
  if (payload.dev !== profile.deviceId) {
    throw new NeteaseError('设备身份已经变过了，这个二维码作废，请重新生成', { status: 400 });
  }
  // 轮询也要用同一份身份（含 _ntes_nuid / WNMCID / MUSIC_A）与那一轮的 NMTID
  const identity = await identityFor(store, payload.nmtid ? { NMTID: payload.nmtid } : {});

  let res;
  try {
    res = await eapiRequest('/api/login/qrcode/client/login', { key, type: 3 }, identity);
  } catch (err) {
    // 网络层失败不当作"扫码失败"：界面上一句"网络波动"比把人踢回第一步好
    record('check', { ok: false, code: err.code || 502, ms: Date.now() - startedAt, message: err.message, sub });
    return {
      status: err.network ? 'network' : 'error',
      code: err.code || 502,
      message: err.network ? `网络波动：${err.message}` : err.message,
    };
  }

  const body = res.body || {};
  const code = Number(body.code);
  const known = QR_STATES[code];

  if (code === 803) {
    const cookie = normalizeCookie(res.cookie);
    if (!cookie.MUSIC_U) {
      record('check', { ok: false, code, ms: Date.now() - startedAt, message: '803 但没有 MUSIC_U', sub });
      return { status: 'error', code, message: '扫码确认了，但网易云没有下发登录凭据（MUSIC_U），请重试' };
    }

    // 拿到凭据后立刻验一次：能读到自己是哪个账号，才说明这个 cookie 真的可用
    let profile = null;
    try {
      profile = await fetchProfile(await identityFor(store, cookie));
    } catch (err) {
      record('profile', { ok: false, code: err.code || 0, ms: 0, message: err.message, sub });
    }
    if (!profile) {
      // cookie 有了但读不到账号：照样绑，但把"未知"说清楚，界面能提示重新登录
      profile = { uid: '', nickname: '（未读到昵称）', avatarUrl: '', vipType: 0 };
    }

    const doc = await writeBinding(store, sub, { cookie, profile });
    record('check', { ok: true, code, ms: Date.now() - startedAt, message: `已绑定 ${profile.nickname}`, sub });
    record('bind', { ok: true, code, ms: Date.now() - startedAt, message: `uid=${profile.uid}`, sub });
    return { status: 'confirmed', code, message: '登录成功', profile, binding: publicBinding(doc) };
  }

  if (known) {
    record('check', { ok: true, code, ms: Date.now() - startedAt, message: known.message, sub });
    return { status: known.status, code, message: body.message || known.message };
  }

  const message = body.message || body.msg || `网易云返回了未预期的结果（code ${code || '?'}）`;
  // 8821 是网易云的风控码：需要人去做行为验证，重试和换 key 都没用
  const risk = code === 8821;
  record('check', { ok: false, code, ms: Date.now() - startedAt, message, sub });
  return {
    status: risk ? 'risk' : 'error',
    code,
    message: risk ? '网易云判定这次登录有风险（8821），请稍后再试，或直接在官方客户端扫码' : message,
  };
}

/* ------------------------------------------------------------------ */
/* 个人数据                                                            */
/* ------------------------------------------------------------------ */

function artistNames(song) {
  const list = song?.ar || song?.artists || [];
  return Array.isArray(list) ? list.map((a) => String(a?.name || '')).filter(Boolean).join(' / ') : '';
}

function coverOf(song) {
  return song?.al?.picUrl || song?.album?.picUrl || song?.album?.artist?.img1v1Url || '';
}

/** 统一成前端现成的 SearchSong 形状（和 /api/netease/search 的输出一致）。 */
export function shapeSong(song) {
  return {
    id: String(song?.id ?? ''),
    name: String(song?.name || ''),
    artist: artistNames(song),
    artistId: String(song?.ar?.[0]?.id || song?.artists?.[0]?.id || ''),
    artists: (song?.ar || song?.artists || []).map((a) => ({ id: String(a?.id || ''), name: String(a?.name || '') })).filter((a) => a.id),
    album: String(song?.al?.name || song?.album?.name || ''),
    albumId: String(song?.al?.id || song?.album?.id || ''),
    cover: coverOf(song),
    duration: Number(song?.dt || song?.duration || 0),
    fee: Number(song?.fee) || 0,
    vip: Number(song?.fee) === 1,
  };
}

/** 用登录态读"我是谁"。失败不抛：调用方自己决定要不要当未登录处理。 */
export async function fetchProfile(identity) {
  const res = await eapiRequest('/api/nuser/account/get', {}, identity);
  const body = res.body || {};
  if (Number(body.code) !== 200 || !body.profile) return null;
  const p = body.profile;
  return {
    uid: String(p.userId ?? p.uid ?? ''),
    nickname: String(p.nickname || ''),
    avatarUrl: String(p.avatarUrl || ''),
    signature: String(p.signature || '').slice(0, 120),
    vipType: Number(p.vipType) || 0,
    level: Number(body.level) || 0,
  };
}

/** 我的歌单（含"我喜欢的音乐"，它是一条 specialType=5 的歌单）。 */
export async function listMyPlaylists(identity, uid, { limit = 60 } = {}) {
  if (!uid) throw new NeteaseError('绑定信息里没有 uid，请重新登录');
  const res = await eapiRequest('/api/user/playlist', {
    uid,
    limit: Math.min(200, Math.max(1, limit)),
    offset: 0,
    includeVideo: false,
  }, identity);
  const body = res.body || {};
  if (Number(body.code) !== 200) {
    throw new NeteaseError(body.message || `读取歌单失败（code ${body.code}）`, { code: body.code });
  }
  const list = Array.isArray(body.playlist) ? body.playlist : [];
  return list.map((p) => ({
    id: String(p.id),
    name: String(p.name || '未命名歌单'),
    cover: String(p.coverImgUrl || ''),
    trackCount: Number(p.trackCount) || 0,
    playCount: Number(p.playCount) || 0,
    // specialType: 5 = 我喜欢的音乐；subscribed = 收藏别人的歌单
    specialType: Number(p.specialType) || 0,
    subscribed: !!p.subscribed,
    creator: String(p.creator?.nickname || ''),
    privacy: Number(p.privacy) || 0,
  }));
}

/**
 * 收藏的专辑。
 *
 * 网易云对应 `/api/album/sublist`：回包是 `{ code, sub: [...] }`（有的版本叫 albums），
 * 每条 `{ id, name, picUrl, size, artists:[{name}], publishTime }`。
 * 这里把两种键名都兼容，字段收成和其它接口一致的形状。
 */
export async function listMyAlbums(identity, uid, { limit = 60, offset = 0 } = {}) {
  if (!uid) throw new NeteaseError('绑定信息里没有 uid，请重新登录');
  const res = await eapiRequest('/api/album/sublist', {
    limit: Math.min(200, Math.max(1, limit)),
    offset: Math.max(0, offset),
    total: true,
  }, identity);
  const body = res.body || {};
  if (Number(body.code) !== 200) {
    throw new NeteaseError(body.message || `读取收藏专辑失败（code ${body.code}）`, { code: body.code });
  }
  const list = Array.isArray(body.sub)
    ? body.sub
    : Array.isArray(body.albums)
      ? body.albums
      : Array.isArray(body.data)
        ? body.data
        : [];
  return list.map((a) => {
    const artists = Array.isArray(a.artists)
      ? a.artists.map((item) => String(item?.name || '')).filter(Boolean).join(' / ')
      : '';
    return {
      id: String(a.id ?? ''),
      name: String(a.name || '未命名专辑'),
      cover: String(a.picUrl || a.picUrlStr || a.cover || ''),
      artist: artists || String(a.artist?.name || ''),
      trackCount: Number(a.size ?? a.songCount ?? 0) || 0,
      publishTime: Number(a.publishTime ?? 0) || 0,
      subscribed: a.subscribed !== false,
      source: 'netease',
    };
  }).filter((item) => item.id);
}

/**
 * 带登录态读歌单详情。**这是本站原来做不到的那一格**：
 * 私密歌单 / 我喜欢的音乐，匿名接口一律 404。
 * 返回形状和公开的 /api/netease/playlist 完全一致，前端可以复用同一套导入逻辑。
 */
export async function fetchPlaylistWithLogin(identity, id, { limit = 300 } = {}) {
  const res = await eapiRequest('/api/v6/playlist/detail', {
    id: String(id),
    n: Math.min(1000, Math.max(1, limit)),
    s: 8,
  }, identity);
  const body = res.body || {};
  if (Number(body.code) !== 200 || !body.playlist) {
    throw new NeteaseError(
      body.message || `读取歌单失败（code ${body.code ?? '?'}）`,
      { code: body.code },
    );
  }
  const pl = body.playlist;
  const trackIds = (pl.trackIds || [])
    .map((t) => String(t.id))
    .filter((s) => /^\d+$/.test(s))
    .slice(0, limit);
  // v6 详情经常顺手带回前若干首完整曲目：能省掉一轮 /api/song/detail 的补全，
  // 全量同步几千首时这点差别很实在。
  const inlineTracks = Array.isArray(pl.tracks) ? pl.tracks.slice(0, limit) : [];
  return {
    id: String(pl.id ?? id),
    name: String(pl.name || '未命名歌单'),
    cover: String(pl.coverImgUrl || ''),
    creator: String(pl.creator?.nickname || ''),
    description: String(pl.description || '').slice(0, 300),
    trackCount: Number(pl.trackCount) || trackIds.length,
    trackIds,
    inlineTracks,
  };
}

/**
 * 收藏的专辑（登录态）。形状和歌单对齐，前端可以用同一套"分组 → 展开 → 播放"逻辑。
 */
export async function listLikedAlbums(identity, { limit = 100 } = {}) {
  const res = await eapiRequest('/api/album/sublist', {
    limit: Math.min(200, Math.max(1, limit)),
    offset: 0,
    total: true,
  }, identity);
  const body = res.body || {};
  const code = Number(body.code);
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  if (code !== 200) throw new NeteaseError(body.message || `读取收藏专辑失败（code ${code}）`, { code });
  const list = Array.isArray(body.subs) ? body.subs : (Array.isArray(body.data) ? body.data : []);
  return list.map((a) => ({
    id: String(a.id),
    name: String(a.name || '未命名专辑'),
    cover: String(a.picUrl || a.coverImgUrl || ''),
    artist: String(a.artist?.name || a.artists?.map?.((x) => x.name).join(' / ') || ''),
    trackCount: Number(a.size) || Number(a.songCount) || 0,
    publishTime: Number(a.publishTime) || 0,
    subscribed: !!a.subscribed,
  }));
}

/** 专辑详情：一次拿到曲目列表（登录态，付费专辑也能读到条目，能否播放另说）。 */
export async function fetchAlbumWithLogin(identity, id) {
  let body = {};
  for (const uri of [`/api/v1/album/${id}`, `/api/album/${id}`]) {
    try {
      const res = await eapiRequest(uri, {}, identity);
      body = res.body || {};
      if (Number(body.code) === 200 && (body.album || body.songs)) break;
    } catch { /* 换下一个地址 */ }
  }
  const album = body.album || body;
  const code = Number(body.code);
  if (process.env.ANEMONE_DEBUG_ALBUM) {
    try {
      console.error('[album-debug] url', `/api/v1/album/${id}`, 'code', code,
        'bodyKeys', Object.keys(body || {}).join(','),
        'albumKeys', Object.keys(album || {}).slice(0, 20).join(','),
        'topSongs', Array.isArray(body?.songs) ? body.songs.length : typeof body?.songs,
        'albumSongs', Array.isArray(album?.songs) ? album.songs.length : typeof album?.songs);
    } catch { /* 调试日志不能影响主流程 */ }
  }
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  // 取曲目：eapi 的 /api/v1/album/{id} 会把 18 首歌放在 body.songs，
  // 而 body.album.songs 是一个**空数组**——按"先看 album.songs"的写法会永远拿到 0 首
  // （前端表现：每张专辑都「没有可显示的曲目」）。两边都看，优先非空的。
  const albumSongs = Array.isArray(album?.songs) ? album.songs : [];
  const topSongs = Array.isArray(body?.songs) ? body.songs : [];
  const songs = albumSongs.length ? albumSongs : topSongs;
  if (!songs.length && code !== 200) {
    throw new NeteaseError(body.message || `读取专辑失败（code ${code || '?'}）`, { code });
  }
  const trackIds = songs.map((s) => String(s.id)).filter((s) => /^\d+$/.test(s));
  return {
    id: String(album?.id ?? id),
    name: String(album?.name || '未命名专辑'),
    cover: String(album?.picUrl || album?.blurPicUrl || ''),
    artist: String(album?.artist?.name || songs[0]?.ar?.[0]?.name || ''),
    description: String(album?.description || '').slice(0, 300),
    trackCount: Number(album?.size) || trackIds.length,
    trackIds,
  };
}

/** 我喜欢的音乐：只取 id 列表（前端拿 id 再去 /api/netease/songs 补元数据）。 */
export async function listLikedIds(identity, uid) {
  if (!uid) throw new NeteaseError('绑定信息里没有 uid，请重新登录');
  const res = await eapiRequest('/api/song/like/get', { uid }, identity);
  const body = res.body || {};
  const code = Number(body.code);
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  if (code !== 200) throw new NeteaseError(body.message || `读取喜欢列表失败（code ${code}）`, { code });
  return {
    ids: (Array.isArray(body.ids) ? body.ids : []).map(String).filter((s) => /^\d+$/.test(s)),
  };
}

/** 每日推荐（按登录账号算）。匿名也能拿到，但登录后才是"你的"。 */
export async function dailyRecommend(identity, { limit = 30 } = {}) {
  const res = await eapiRequest('/api/v3/discovery/recommend/songs', {}, identity);
  const body = res.body || {};
  if (Number(body.code) !== 200) {
    throw new NeteaseError(body.message || `读取每日推荐失败（code ${body.code}）`, { code: body.code });
  }
  const songs = body.data?.dailySongs || body.recommend || [];
  return (Array.isArray(songs) ? songs : []).slice(0, limit).map(shapeSong);
}

/** 红心 / 取消红心。 */
/**
 * 搜索歌曲。登录态和匿名都能用：云搜索接口优先，失败再退回旧版 search/get。
 * 返回形状和歌单里的曲目一致，前端可以复用同一套列表。
 */
export async function searchSongs(identity, keyword, { limit = 30, offset = 0 } = {}) {
  const s = String(keyword || '').trim().slice(0, 60);
  if (!s) return { songs: [], total: 0 };
  const size = Math.min(50, Math.max(1, Number(limit) || 30));
  const start = Math.max(0, Number(offset) || 0);

  let body = null;
  try {
    body = (await eapiRequest('/api/cloudsearch/pc', {
      s, type: 1, limit: size, offset: start, total: true,
    }, identity)).body;
  } catch {
    body = null;
  }
  const cloudSongs = body?.result?.songs;
  if (Array.isArray(cloudSongs) && Number(body?.code) === 200) {
    return {
      songs: cloudSongs.map(shapeSong).filter((song) => song.id),
      total: Number(body.result.songCount) || cloudSongs.length,
    };
  }

  const res = await eapiRequest('/api/search/get', {
    s, type: 1, limit: size, offset: start,
  }, identity);
  const fallback = res.body || {};
  if (Number(fallback.code) !== 200) {
    throw new NeteaseError(fallback.message || `搜索失败（code ${fallback.code}）`, { code: fallback.code });
  }
  const songs = fallback.result?.songs || [];
  return {
    songs: songs.map(shapeSong).filter((song) => song.id),
    total: Number(fallback.result?.songCount) || songs.length,
  };
}

/**
 * 把一次播放上报到网易云「听歌排行」（web 端的 feedback/weblog）。
 * time 是本次播放的秒数（web 端一般 30s 以上才记一次）。
 */
export async function scrobbleSong(identity, id, time = 30, sourceId = '') {
  const songId = Number(id);
  const source = Number(sourceId) || 0;
  const seconds = Math.max(30, Math.round(Number(time) || 0));
  const keep = String(source);
  const clientlog = {
    profile: 'clientlogOsx',
    origin: 'https://clientlog.music.163.com',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 NeteaseMusicDesktop/3.1.14.3459',
  };

  // 新版客户端走 clientlog：先 startplay，再 play；只发 play 不会计进最近播放。
  try {
    await eapiRequest('/api/feedback/weblog', {
      logs: JSON.stringify([{
        action: 'startplay',
        json: { id: songId, type: 'song', mainsite: '1', mainsiteWeb: '1', content: `id=${keep}` },
      }]),
    }, identity, clientlog);
    const res = await eapiRequest('/api/feedback/weblog', {
      logs: JSON.stringify([{
        action: 'play',
        json: {
          download: 0, end: 'playend', id: songId, sourceId: source,
          time: seconds, type: 'song', wifi: 0, source: 'list',
          mainsite: '1', mainsiteWeb: '1', content: `id=${keep}`,
        },
      }]),
    }, identity, clientlog);
    if (Number(res?.body?.code) === 200) return { ...(res.body || {}), _http: res.status };
  } catch { /* 回退到网页 weblog */ }

  const logs = [{
    action: 'play',
    json: {
      download: 0, end: 'playend', id: String(id), sourceId: String(sourceId || ''),
      time: seconds, type: 'song', wifi: 0, source: 'list',
    },
  }];
  let res = await weapiRequest('/api/feedback/weblog', { logs: JSON.stringify(logs) }, identity, { queryCookie: true });
  if (Number(res?.body?.code) !== 200) {
    try { res = await weapiRequest('/api/scrobble', { logs: JSON.stringify(logs) }, identity, { queryCookie: true }); } catch { /* 保持第一次结果 */ }
  }
  return { ...(res?.body || {}), _http: res?.status };
}

export async function setSongLike(identity, uid, id, like) {
  if (!uid) throw new NeteaseError('绑定信息里没有 uid，请重新登录');
  const res = await eapiRequest('/api/song/like', {
    trackId: String(id),
    userid: String(uid),
    like: !!like,
  }, identity);
  const body = res.body || {};
  const code = Number(body.code);
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  if (code !== 200) throw new NeteaseError(body.message || `操作失败（code ${code}）`, { code });
  return { ok: true, like: !!like, id: String(id) };
}

/** 诊断报告：给站长看的，里面没有 cookie、没有昵称，只有事件与状态。 */
export async function diagnostics(store) {
  const secret = await getSecrets(store).catch(() => null);
  return {
    config: neteaseLoginConfig(),
    secrets: secret ? { source: secret.source } : null,
    events: recentEvents(),
    now: new Date().toISOString(),
  };
}

/* ================================================================== */
/* 云盘（你上传到网易云的那些歌）                                        */
/* ================================================================== */
/*
 * 为什么单独做：云盘曲目**只有登录态能读**，匿名接口一律拿不到（列表、详情、播放地址都是）。
 * 它和 VIP 曲目是两件事 —— 云盘里是用户自己上传的文件，不涉及会员版权档；
 * 所以这里可以放心用登录态取地址，但仍然**只认云盘里的 id**（见 assertCloudSong）：
 * 这个端点不能变成"拿用户 cookie 换任意 VIP 音频"的通用后门。
 *
 * 加密方式用 weapi：上游给 `/api/v1/cloud/get` 指定的就是 weapi，eapi 不认。
 */

const CLOUD_TTL_MS = 3 * 60 * 1000;
const cloudListCache = new Map();        // uid → { at, songs }
const cloudMemberCache = new Map();      // `${uid}:${id}` → { at, ok }
const CLOUD_AUDIO_CACHE_MS = 10 * 60 * 1000;
const cloudAudioCache = new Map();       // `${uid}:${id}` → { at, info }

/** 云盘条目 → 前端能直接用的形状。字段在不同账号/匹配状态下会缺，所以每个都给了回落。 */
export function shapeCloudSong(item) {
  const s = item?.simpleSong || {};
  const artists = Array.isArray(s.ar) ? s.ar.map((a) => a.name).filter(Boolean).join(' / ') : '';
  return {
    id: String(item?.songId ?? item?.id ?? s.id ?? ''),
    cloudId: String(item?.id ?? ''),
    name: String(item?.songName || s.name || '未命名'),
    artist: String(item?.artist || artists || ''),
    album: String(item?.album || s.al?.name || ''),
    cover: String(item?.cover || s.al?.picUrl || ''),
    duration: Number(s.dt) || 0,
    fileSize: Number(item?.fileSize) || 0,
    bitrate: Number(item?.bitrate) || 0,
    // 有的账号只给 addTime，有的给 creationTime；毫秒还是秒也不统一
    addTime: Number(item?.addTime || item?.creationTime) || 0,
    matched: Boolean(item?.simpleSong),
  };
}

/** 云盘列表。`limit` 上限按接口经验取 200。 */
export async function listCloudSongs(identity, uid, { limit = 200, offset = 0 } = {}) {
  if (!uid) throw new NeteaseError('绑定信息里没有 uid，请重新登录');
  const cacheKey = String(uid);
  const hit = cloudListCache.get(cacheKey);
  if (!offset && hit && Date.now() - hit.at < CLOUD_TTL_MS) return hit.songs;

  const res = await weapiRequest('/api/v1/cloud/get', {
    limit: Math.min(200, Math.max(1, limit)),
    offset: Math.max(0, offset),
  }, identity);
  const body = res.body || {};
  const code = Number(body.code);
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  if (code !== 200) throw new NeteaseError(body.message || `读取云盘失败（code ${code}）`, { code });
  const songs = (Array.isArray(body.data) ? body.data : []).map(shapeCloudSong).filter((s) => s.id);
  if (!offset) cloudListCache.set(cacheKey, { at: Date.now(), songs });
  return songs;
}

/**
 * 这个 id 到底在不在云盘里。播放前必须问一次 —— 否则端点就成了任意曲目的音频代理。
 * 结果按 id 缓存 5 分钟：`/api/v1/cloud/get/byids` 是精确查询，比翻列表可靠。
 */
async function assertCloudSong(identity, uid, id) {
  const key = `${uid}:${id}`;
  const hit = cloudMemberCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) {
    if (!hit.ok) throw new NeteaseError('这首不在你的云盘里', { status: 403 });
    return;
  }
  const res = await weapiRequest('/api/v1/cloud/get/byids', { songIds: [String(id)] }, identity);
  const list = Array.isArray(res.body?.data) ? res.body.data : [];
  const ok = list.some((item) => String(item?.songId ?? item?.id) === String(id));
  cloudMemberCache.set(key, { at: Date.now(), ok });
  if (!ok) throw new NeteaseError('这首不在你的云盘里', { status: 403 });
}

/**
 * 解析云盘曲目的播放地址。
 * 请求 `br=999000`：云盘放的是**你自己上传的文件**，不涉及会员音质档位；
 * 128k 的免费档限制只针对版权曲目（见 README 的「码率规则」）。
 */
export async function resolveCloudAudio(identity, uid, id) {
  const cacheKey = `${uid}:${id}`;
  const hit = cloudAudioCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CLOUD_AUDIO_CACHE_MS) return hit.info;

  await assertCloudSong(identity, uid, id);
  const res = await weapiRequest('/api/song/enhance/player/url', {
    ids: JSON.stringify([String(id)]),
    br: 999000,
  }, identity);
  const body = res.body || {};
  const code = Number(body.code);
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  const d = Array.isArray(body.data) ? body.data[0] : null;
  if (code !== 200 || !d?.url) {
    throw new NeteaseError(`云盘曲目没有可播放地址（code ${code || d?.code || '?'}）`, { code, status: 404 });
  }
  const info = {
    url: d.url,
    via: 'cloud',
    bitrate: Number(d.br) || 0,
    bytes: Number(d.size) || 0,
    type: d.type || 'mp3',
    trial: !!d.freeTrialInfo,
  };
  cloudAudioCache.set(cacheKey, { at: Date.now(), info });
  return info;
}

/**
 * 解析普通曲目（含会员 / 付费档）的播放地址 —— **用绑定账号自己的会话**。
 *
 * 用 **v1 接口 + `level` 档位**（Folia 的 `getSongUrl` 也是这条），而不是老的 `br`。
 * 网易云这套 v1 接口认的档位从高到低是：
 *
 *   jymaster   超清母带（部分黑胶 / 会员曲目才有，通常 FLAC 24bit 以上）
 *   sky        高清臻音（2023 年后上线的空间 / 高解析档，同样是 FLAC）
 *   jyeffect   沉浸环绕声（网易云自己做的空间音频，双声道下通常仍是 FLAC）
 *   hires      Hi-Res（> 44.1kHz / 24bit 的 FLAC）
 *   lossless   无损（44.1kHz / 16bit FLAC）
 *   exhigh     极高（320kbps MP3）
 *   higher     较高（192kbps MP3）
 *   standard   标准（128kbps MP3）
 *
 * 关键实测：**请求一个档位，服务端会按账号权益自己向下返回**。比如，
 * 请求 `hires` 时，只有 `lossless` 权益的账号会直接拿到 `lossless`，
 * 而不是报错。所以「请求最高档」并不等于「必须走完整条梯子」：多数情况下一次请求
 * 就拿到了这个账号能拿到的最高档（响应里的 `d.level` 才是真实档位）。
 *
 * 真正需要梯子的情况只有两种：`-460` 风控抖动、以及歌曲本身有单独的版权 / 数字专辑限制。
 * 所以这里仍然保留整条梯子做兜底，但顺序改成 **从高到低**，先拿最好的。
 *
 * 只在 `/api/netease/login/audio` 里用，且必须带签名 token ——
 * 匿名路径 `/api/netease/audio` 一行没改，仍然只问免费档。
 */
export const AUDIO_LEVELS = ['jymaster', 'sky', 'jyeffect', 'hires', 'lossless', 'exhigh', 'higher', 'standard'];

/** 界面 / 手写 URL 的别名表。'auto' 表示「账号能拿到的最高档」。 */
const LEVEL_ALIASES = {
  auto: 'auto', best: 'auto', max: 'auto', top: 'auto',
  jymaster: 'jymaster', master: 'jymaster', '超清母带': 'jymaster', '母带': 'jymaster',
  sky: 'sky', '高清臻音': 'sky', '臻音': 'sky',
  jyeffect: 'jyeffect', '沉浸环绕声': 'jyeffect', '沉浸': 'jyeffect',
  hires: 'hires', 'hi-res': 'hires', 'hi_res': 'hires', 'hi-res-lossless': 'hires',
  lossless: 'lossless', '无损': 'lossless', flac: 'lossless',
  exhigh: 'exhigh', high: 'exhigh', '极高': 'exhigh',
  higher: 'higher', '较高': 'higher',
  standard: 'standard', std: 'standard', '标准': 'standard',
};

/** 允许 'high' / '无损' 这种界面叫法；未知值回落到 exhigh（保守，不越权索取）。 */
export function normalizeAudioLevel(level) {
  const raw = String(level ?? '').trim().toLowerCase();
  if (!raw) return 'auto';
  return LEVEL_ALIASES[raw] || 'exhigh';
}

const trackAudioCache = new Map();
const TRACK_AUDIO_TTL_MS = 10 * 60 * 1000;

/**
 * 下载接口：`/api/song/enhance/download/url/v1`
 *
 * 为什么播放也要用它：**播放接口 `/player/url/v1` 会被风控打成 `-460`**（实测本机账号
 * 连续请求后整条播放接口都回 -460），但下载接口在同一时刻仍然给出母带 / 沉浸的原始 FLAC：
 *
 *   jymaster → FLAC 24bit / 192kHz（约 5.5 Mbps，单曲 160MB）
 *   jyeffect → FLAC 24bit / 96kHz （约 3.2 Mbps，单曲 90MB）
 *
 * 所以它是「高档位」的第一来源，播放接口退居第二：两边谁给的档位高用谁。
 * 下载地址是带时效签名的 CDN 直链（约 30 分钟），支持 Range，能直接喂给 <audio>。
 */
async function downloadAudioUrl(identity, id, level) {
  const res = await eapiRequest('/api/song/enhance/download/url/v1', {
    id: String(id),
    level,
    encodeType: 'flac',
  }, identity, { timeout: 15000 });
  const body = res.body || {};
  const code = Number(body.code);
  if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
  // 播放接口回数组，下载接口可能回对象：两种都接住
  const arr = Array.isArray(body.data) ? body.data : (body.data ? [body.data] : []);
  const d = arr[0];
  if (code !== 200 || !d?.url) return null;
  return {
    url: d.url,
    via: `download@${String(d.level || level).toLowerCase()}`,
    level: String(d.level || level).toLowerCase(),
    requested: level,
    bitrate: Number(d.br) || 0,
    bytes: Number(d.size) || 0,
    type: d.type || 'flac',
    trial: !!d.freeTrialInfo,
    source: 'download',
  };
}


export async function resolveTrackAudio(identity, id, { level = 'auto' } = {}) {
  const key = String(id);
  const wanted = normalizeAudioLevel(level);
  // 缓存按「歌 + 请求档」分开：用户把在线音质钉在 standard 时，
  // 不该拿回之前 auto 解析出来的母带地址（那等于设置没生效）。
  const cacheKey = `${key}:${wanted}`;
  const hit = trackAudioCache.get(cacheKey);
  if (hit && Date.now() - hit.at < (hit.ttl || TRACK_AUDIO_TTL_MS)) return hit.info;

  // 'auto' = 请求最高档（服务端按权益自己降）；显式档位 = 用户给的上限。
  const startIdx = wanted === 'auto' ? 0 : Math.max(0, AUDIO_LEVELS.indexOf(wanted));
  const chain = AUDIO_LEVELS.slice(startIdx);
  /** 档位排名：0 最好；不认识的档排最后。 */
  const rank = (lv) => {
    const i = AUDIO_LEVELS.indexOf(String(lv || '').toLowerCase());
    return i < 0 ? 99 : i;
  };
  // 一次成功响应算「探到一档」。网易云偶尔会把高请求回落到有损档，
  // 而低一档反而给无损（实测：jymaster → higher，lossless → lossless），
  // 所以不能拿到第一个 url 就收手：最多探 3 档，取其中最好的。
  const MAX_PROBES = 3;
  /** 'auto' 的目标是母带（rank 0）；显式档位就是用户给的上限。 */
  const wantedRank = wanted === 'auto' ? 0 : rank(wanted);
  const targetLevel = wanted === 'auto' ? 'jymaster' : wanted;
  let best = null;
  let lastError = null;

  // A. 高档位先问下载接口：它给原始 FLAC（母带 24/192、沉浸 24/96），
  //    而且播放接口被 -460 风控时它仍然可用。
  if (rank(targetLevel) <= rank('lossless')) {
    const got = await downloadAudioUrl(identity, key, targetLevel).catch(() => null);
    // 试听片段不算数：宁可让播放接口 / 匿名链路给完整档
    if (got && !got.trial) best = got;
  }

  // B. 只有还没拿到「请求档或更好」时，才去问播放接口。
  if (!best || rank(best.level) > wantedRank) {
    for (let attempt = 0; attempt < 2; attempt++) {
    const tried = [];
    let lastCode = 0;
    let transient = false;
    let answered = 0;
    for (const lv of chain) {
      let res;
      try {
        res = await eapiRequest('/api/song/enhance/player/url/v1', {
          ids: JSON.stringify([key]),
          level: lv,
          encodeType: 'flac',
        }, identity);
      } catch (err) {
        // 网络抖动 / 上游 502：记一笔，继续走下一档
        tried.push(`${lv}:net`);
        transient = true;
        continue;
      }
      const body = res.body || {};
      const code = Number(body.code);
      lastCode = code;
      if (code === 301) throw new NeteaseError('登录已失效，请重新扫码', { code });
      const d = Array.isArray(body.data) ? body.data[0] : null;
      tried.push(`${lv}:${d?.url ? 'ok' : (code || d?.code || 'no-url')}`);
      // -460 常见于"请求太快 / 风控"，不是版权结论；下一轮值得重试
      if ([-460, 502, 503, 0].includes(code) || (!code && !d?.url)) transient = true;
      if (code !== 200 || !d?.url) continue;

      answered += 1;
      const gotLevel = String(d.level || lv).toLowerCase();
      const info = {
        url: d.url,
        via: `login@${gotLevel}`,
        level: gotLevel,
        // 服务端可能回一个比请求更高的档（例如请求 exhigh 回 lossless），
        // 也可能是它自己降级后的档；两个方向都如实记录。
        requested: lv,
        bitrate: Number(d.br) || 0,
        bytes: Number(d.size) || 0,
        type: d.type || 'mp3',
        trial: !!d.freeTrialInfo,
        tried,
      };
      if (!best || rank(gotLevel) < rank(best.level)) best = info;

      // 达到「请求档」就收手；auto 拿到达 lossless 及以上也收手
      // （账号有更高级权益时，服务端通常第一发就给，再探只是白花请求）。
      if (wanted !== 'auto' && rank(gotLevel) <= rank(wanted)) break;
      if (wanted === 'auto' && rank(gotLevel) <= rank('lossless')) break;
      if (gotLevel === AUDIO_LEVELS[0]) break;
      if (answered >= MAX_PROBES) break;
    }

    if (best) {
      // 用户钉了高档、实际却被回落到两档以上（例如要母带回 320k），
      // 多半是瞬时的风控 / CDN 档位抖动：等一拍再走一轮，别直接认命。
      const gap = wanted === 'auto' ? 0 : rank(best.level) - rank(wanted);
      if (attempt === 0 && gap >= 2) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      break;
    }
    // 只在"看起来是瞬时的失败"时重试一次，避免版权曲目白白多等 400ms
    if (attempt === 0 && transient) {
      await new Promise((r) => setTimeout(r, 420));
      continue;
    }
    // 播放接口彻底没给：记下原因，出去再试下载接口（C），别在这里抛死
    lastError = { code: lastCode, tried };
    break;
  }
  }

  // C. 播放接口也没给（低档位请求 / 全被 -460）：再用下载接口兜底一次。
  if (!best && rank(targetLevel) > rank('lossless')) {
    const got = await downloadAudioUrl(identity, key, targetLevel).catch(() => null);
    if (got && !got.trial) best = got;
  }

  /* D. eapi 全灭但账号其实能听：换 weapi（网页播放器那套传输）再问一次。
   *
   * 实测（同一账号、同一首歌、同一时刻）：eapi 的 player/url/v1 对所有档位都回
   * `-460 检测到您的网络环境存在风险，请稍后再试`，而 weapi 的同名接口直接给出
   * 320kbps 的地址（HTTP 206 + audio/mpeg）。这不是版权问题，是 eapi 这条传输被风控。
   * 所以只换传输、不换歌：同一首歌、同一个账号、同一个版本。 */
  if (!best) {
    for (const lv of ['lossless', 'exhigh', 'standard']) {
      try {
        const res = await weapiRequest('/api/song/enhance/player/url/v1', {
          ids: JSON.stringify([key]),
          level: lv,
          encodeType: lv === 'lossless' ? 'flac' : 'mp3',
        }, identity);
        const body = res.body || {};
        const d = Array.isArray(body.data) ? body.data[0] : body.data;
        if (Number(body.code) !== 200 || !d?.url) continue;
        const gotLevel = String(d.level || lv).toLowerCase();
        best = {
          url: d.url,
          via: `weapi@${gotLevel}`,
          level: gotLevel,
          requested: lv,
          bitrate: Number(d.br) || 0,
          bytes: Number(d.size) || 0,
          type: d.type || (gotLevel === 'lossless' ? 'flac' : 'mp3'),
          trial: !!d.freeTrialInfo,
          transport: 'weapi',
        };
        break;
      } catch { /* 换下一档 */ }
    }
  }

  if (best) {
    // 有损结果（exhigh / higher / standard）只缓存 60 秒：网易云的档位会随请求波动，
    // 撞上一次 128k 不该把这首歌锁死 10 分钟（用户会以为"切档没效果"）。
    const ttl = rank(best.level) >= 5 ? 60 * 1000 : TRACK_AUDIO_TTL_MS;
    trackAudioCache.set(cacheKey, { at: Date.now(), info: best, ttl });
    if (trackAudioCache.size > 300) {
      [...trackAudioCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 120)
        .forEach(([k]) => trackAudioCache.delete(k));
    }
    return best;
  }
  // 所有档位、两条传输都拿不到：只有这时才认定「这首确实播不了」。
  const detail = lastError?.tried?.join('、') || `code ${lastError?.code || '?'}`;
  throw new NeteaseError(
    '网易云没有返回这首的可播放地址（可能已被风控或下架）',
    { code: lastError?.code, status: 404, detail },
  );
}

/* ---------------- 云盘音频的短期签名（<audio> 带不了 Bearer） ---------------- */

const CLOUD_AUDIO_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 给某首歌签一个音频 URL。
 *
 * 为什么需要：`<audio src>` 是浏览器自己发的请求，**带不上本站的 Bearer 令牌**，
 * 也不能让音频端点裸奔（否则谁都能拿站长 cookie 换音频）。
 * 所以列表接口顺手把「sub + 歌曲 id + 过期时间」签进 URL，音频端点只认这个签名。
 * 30 天是权衡：播放列表存在 localStorage 里，太短会在某天突然全部放不出声音。
 *
 * kind 区分两种用途：
 *   · cloud-audio：云盘曲目（播放前还要确认 id 真在云盘里）
 *   · track-audio：普通曲目 / 会员曲目（只校验"这个 sub 的绑定还在"）
 */
export async function signAudioUrl(store, sub, id, kind = 'track-audio', level = 'exhigh') {
  const secret = await getSecrets(store);
  const payload = {
    kind,
    sub,
    id: String(id),
    // 音质档位钉进签名：改 URL 上的 level 是无效的（会被签名校验拦掉）
    ...(kind === 'track-audio' ? { level: normalizeAudioLevel(level) } : {}),
    exp: Date.now() + CLOUD_AUDIO_TOKEN_TTL_MS,
  };
  const token = signToken(secret, payload);
  return `/api/netease/login/audio?id=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}`;
}

export async function cloudAudioUrl(store, sub, id) {
  return signAudioUrl(store, sub, id, 'cloud-audio');
}

/** 校验音频 URL 上的签名，返回 { kind, sub, id }；不合法就抛。 */
export async function verifyCloudAudioToken(store, token) {
  const secret = await getSecrets(store);
  const payload = verifyToken(secret, token, {
    label: '音频链接',
    expired: '已过期，请回「云盘」里再点一次播放',
  });
  if (!['cloud-audio', 'track-audio'].includes(payload?.kind) || !payload?.sub || !payload?.id) {
    throw new NeteaseError('音频签名不完整，请回「云盘」里再点一次播放', { status: 400 });
  }
  return payload;
}
