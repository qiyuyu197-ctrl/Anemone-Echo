'use strict';

/**
 * 在线更新检查 + 离线更新包安装。
 *
 * 在线：读 GitHub release 的 latest，和本地 package.json 的 version 比。
 *       如果 release 里带 update.json（打包工具生成的清单）就用它，能拿到
 *       补丁包的 sha256 与说明；没有就只报"有新版本"并给发布页链接。
 * 离线：读用户选的 .zip 补丁包（格式 anemone-patch），校验每个文件的 sha256，
 *       全部通过才写盘；写盘前把原文件备份到 userData/update-backup。
 *
 * 补丁包只包含代码与静态资源（app/、public/*.html、public/src、public/styles、
 * public/vendor、package.json），不含 public/assets 那几 GB 素材。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { net } = require('electron');
const { readZip } = require('./zip.cjs');

const OWNER = 'qiyuyu197-ctrl';
const REPO = 'Anemone-Echo';
const API_LATEST = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const PATCH_FORMAT = 'anemone-patch';
const MANIFEST_NAME = 'manifest.json';
const CHECK_TIMEOUT_MS = 9000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_PATCH_BYTES = 220 * 1024 * 1024;

/* ── 版本号 ─────────────────────────────────────────────────────────── */

function normalizeVersion(value) {
  const text = String(value || '').trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+]([\w.]+))?$/.exec(text);
  if (!match) return null;
  return {
    text,
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] || '',
  };
}

/** a<b 返回 -1，相等 0，a>b 返回 1。 */
function compareVersions(a, b) {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) {
      return left.parts[index] < right.parts[index] ? -1 : 1;
    }
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

/* ── 工具 ───────────────────────────────────────────────────────────── */

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function safeRelative(rel) {
  const text = String(rel || '').replace(/\\/g, '/').trim();
  if (!text) return '';
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) return '';
  const parts = text.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return '';
  return parts.join('/');
}

async function fetchWithTimeout(url, { timeout = CHECK_TIMEOUT_MS, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await net.fetch(url, {
      signal: controller.signal,
      // 刚发布的版本/补丁必须立刻可见：CDN 与 Chromium 的缓存都要绕开。
      cache: 'no-store',
      headers: {
        'user-agent': 'Anemone-Echo-Updater',
        accept: 'application/json, */*',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
        ...headers,
      },
      redirect: 'follow',
    });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

function createUpdater({ app, dialog, getWindow, log = console, version }) {
  // __dirname = <install>/resources/app/app/desktop
  // 补丁里的路径是相对 <install>/resources/app 的（和 package.json 同级）。
  const appRoot = path.resolve(__dirname, '..', '..');
  const stateFile = () => path.join(app.getPath('userData'), 'update-state.json');
  const backupRoot = () => path.join(app.getPath('userData'), 'update-backup');

  function currentVersion() {
    return normalizeVersion(version)?.text || String(version || '0.0.0');
  }

  function readState() {
    try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; }
  }

  function writeState(patch) {
    try {
      const next = { ...readState(), ...patch, updatedAt: new Date().toISOString() };
      fs.writeFileSync(stateFile(), JSON.stringify(next, null, 2));
    } catch (error) {
      log.warn?.('[updater] 写状态失败', error?.message || error);
    }
  }

  /* ── 在线检查 ─────────────────────────────────────────────────────── */

  /** 检查结果缓存：GitHub 未登录接口是 60 次/小时，连点几次就没了。 */
  let checkCache = null;
  const CHECK_CACHE_MS = 5 * 60 * 1000;

  async function check({ force = false } = {}) {
    if (!force && checkCache && Date.now() - checkCache.at < CHECK_CACHE_MS) {
      return { ...checkCache.report, cached: true };
    }
    const base = {
      ok: false,
      current: currentVersion(),
      latest: '',
      hasUpdate: false,
      notes: '',
      pageUrl: `https://github.com/${OWNER}/${REPO}/releases`,
      publishedAt: '',
      package: null,
      error: '',
      offline: false,
    };
    let release;
    try {
      const response = await fetchWithTimeout(API_LATEST);
      if (response.status === 404) return { ...base, ok: true, error: '' };
      if (response.status === 403 || response.status === 429) {
        // 未登录接口 60 次/小时；点太多次或和别人共用一个出口 IP 都会撞上。
        return {
          ...base,
          rateLimited: true,
          error: 'GitHub 限流了（未登录接口每小时 60 次），过一会儿再试；也可以直接用下方的离线更新包。',
        };
      }
      if (!response.ok) {
        return { ...base, error: `更新服务返回 ${response.status}` };
      }
      release = await response.json();
    } catch (error) {
      const offline = error?.name === 'AbortError' || /fetch failed|ENOTFOUND|EAI_AGAIN|network/i.test(String(error?.message));
      return { ...base, offline, error: offline ? '网络不可用，请检查网络后重试，或使用离线更新包。' : String(error?.message || error) };
    }

    const latest = normalizeVersion(release?.tag_name || release?.name)?.text || '';
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const manifestAsset = assets.find((asset) => /(^|\/)update\.json$/i.test(asset.name || ''));
    const patchAsset = assets.find((asset) => /patch.*\.zip$/i.test(asset.name || ''));
    const result = {
      ...base,
      ok: true,
      latest: latest || currentVersion(),
      pageUrl: release?.html_url || base.pageUrl,
      notes: String(release?.body || '').slice(0, 4000),
      publishedAt: release?.published_at || '',
      package: patchAsset
        ? {
          name: patchAsset.name,
          size: Number(patchAsset.size) || 0,
          url: patchAsset.browser_download_url,
          sha256: '',
        }
        : null,
    };
    if (manifestAsset?.browser_download_url) {
      try {
        // 加个时间戳：GitHub 的发布附件走 CDN，同一版本重新上传清单后
        // 光靠 no-cache 有时还会读到旧的，查询串是最稳的绕过方式。
        const manifestUrl = `${manifestAsset.browser_download_url}${manifestAsset.browser_download_url.includes('?') ? '&' : '?'}t=${Date.now()}`;
        const manifestResponse = await fetchWithTimeout(manifestUrl, { timeout: 6000 });
        if (manifestResponse.ok) {
          const manifest = await manifestResponse.json();
          const manifestVersion = normalizeVersion(manifest?.version)?.text;
          if (manifestVersion) result.latest = manifestVersion;
          if (manifest?.notes) result.notes = String(manifest.notes).slice(0, 4000);
          if (manifest?.package?.name) {
            result.package = {
              name: String(manifest.package.name),
              size: Number(manifest.package.size) || 0,
              url: String(manifest.package.url || result.package?.url || ''),
              sha256: String(manifest.package.sha256 || ''),
            };
          }
        }
      } catch { /* 清单读不到就用 release 自己的信息 */ }
    }
    result.hasUpdate = Boolean(result.latest) && compareVersions(result.latest, result.current) > 0;
    // 只缓存成功的结果：失败时用户重试应该真的重试。
    checkCache = { at: Date.now(), report: result };
    return result;
  }

  /* ── 下载在线补丁 ─────────────────────────────────────────────────── */

  async function download(pkg, { onProgress } = {}) {
    const url = String(pkg?.url || '');
    if (!/^https:\/\//i.test(url)) return { ok: false, error: '下载地址不可用。' };
    const targetDir = path.join(app.getPath('temp'), 'anemone-update');
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, safeRelative(pkg.name)?.split('/').pop() || `patch-${Date.now()}.zip`);

    try {
      const response = await fetchWithTimeout(url, { timeout: DOWNLOAD_TIMEOUT_MS });
      if (!response.ok) return { ok: false, error: `下载失败：${response.status}` };
      const total = Number(response.headers.get('content-length')) || Number(pkg.size) || 0;
      if (total > MAX_PATCH_BYTES) return { ok: false, error: '补丁包超过大小上限。' };
      const chunks = [];
      let received = 0;
      const reader = response.body?.getReader?.();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
          received += value.length;
          onProgress?.({ received, total });
          if (received > MAX_PATCH_BYTES) return { ok: false, error: '补丁包超过大小上限。' };
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        chunks.push(buffer);
        received = buffer.length;
        onProgress?.({ received, total: received });
      }
      const buffer = Buffer.concat(chunks);
      if (pkg.sha256) {
        const digest = sha256(buffer);
        if (digest.toLowerCase() !== String(pkg.sha256).toLowerCase()) {
          return { ok: false, error: '补丁包校验失败（sha256 不匹配），已丢弃。' };
        }
      }
      fs.writeFileSync(target, buffer);
      return { ok: true, file: target, size: buffer.length };
    } catch (error) {
      return { ok: false, error: `下载失败：${error?.message || error}` };
    }
  }

  /* ── 离线包 ───────────────────────────────────────────────────────── */

  function readManifest(buffer) {
    const files = readZip(buffer);
    const raw = files.get(MANIFEST_NAME);
    if (!raw) throw new Error('补丁包里没有 manifest.json');
    let manifest;
    try { manifest = JSON.parse(raw.toString('utf8')); } catch { throw new Error('manifest.json 不是合法 JSON'); }
    if (manifest?.format !== PATCH_FORMAT) throw new Error('不是 Anemone Echo 更新包');
    return { manifest, files };
  }

  function inspect(file) {
    const target = String(file || '');
    const base = {
      ok: false,
      file: target,
      current: currentVersion(),
      version: '',
      notes: '',
      builtAt: '',
      files: 0,
      bytes: 0,
      canApply: false,
      error: '',
    };
    if (!target) return { ...base, error: '没有选择安装包。' };
    let stat;
    try { stat = fs.statSync(target); } catch { return { ...base, error: '找不到这个文件。' }; }
    if (!stat.isFile()) return { ...base, error: '选的不是文件。' };
    if (stat.size > MAX_PATCH_BYTES) return { ...base, error: '补丁包超过大小上限。' };

    let manifest;
    let files;
    try {
      const buffer = fs.readFileSync(target);
      ({ manifest, files } = readManifest(buffer));
    } catch (error) {
      return { ...base, error: String(error?.message || error) };
    }

    const version = normalizeVersion(manifest?.version);
    if (!version) return { ...base, error: '清单里的版本号不合法。' };
    const list = Array.isArray(manifest.files) ? manifest.files : [];
    if (!list.length) return { ...base, error: '清单里没有文件。' };

    let bytes = 0;
    const problems = [];
    for (const entry of list) {
      const rel = safeRelative(entry?.path);
      if (!rel) { problems.push('非法路径'); break; }
      const data = files.get(rel);
      if (!data) { problems.push(`缺少 ${rel}`); break; }
      const digest = sha256(data);
      if (entry.sha256 && digest !== String(entry.sha256).toLowerCase()) {
        problems.push(`${rel} 校验不一致`);
        break;
      }
      if (entry.size && Number(entry.size) !== data.length) {
        problems.push(`${rel} 长度不符`);
        break;
      }
      bytes += data.length;
    }
    if (problems.length) return { ...base, error: `补丁包校验失败：${problems[0]}` };

    const current = currentVersion();
    const newer = compareVersions(version.text, current) > 0;
    const same = compareVersions(version.text, current) === 0;
    return {
      ...base,
      ok: true,
      version: version.text,
      notes: String(manifest.notes || '').slice(0, 4000),
      builtAt: String(manifest.builtAt || ''),
      files: list.length,
      bytes,
      canApply: true,
      older: compareVersions(version.text, current) < 0,
      same,
      newer,
    };
  }

  /** 按"文件名.tmp-随机"写、再 rename：中途失败不会留下半个文件。 */
  function writeAtomic(target, data) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  }

  function pruneBackups(keep = 3) {
    try {
      const root = backupRoot();
      if (!fs.existsSync(root)) return;
      const dirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      while (dirs.length > keep) {
        const stale = dirs.shift();
        fs.rmSync(path.join(root, stale), { recursive: true, force: true });
      }
    } catch { /* 清理失败不影响安装 */ }
  }

  /**
   * package.json 要合并而不是覆盖：仓库里的那份没有 "main"，
   * 而安装目录里那份靠 "main": "app/desktop/main.cjs" 才能启动。
   * 其他文件一律按补丁内容整份替换。
   */
  function payloadFor(rel, data, existing) {
    if (rel !== 'package.json') return data;
    let next = {};
    let prev = {};
    try { next = JSON.parse(data.toString('utf8')); } catch { return data; }
    if (existing) {
      try { prev = JSON.parse(existing.toString('utf8')); } catch { prev = {}; }
    }
    const merged = { ...prev, ...next };
    merged.main = prev.main || next.main || 'app/desktop/main.cjs';
    return Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  }

  /** 装之前先确认"这就是应用根目录"，认错地方会把补丁写到不相关的位置。 */
  function checkAppRoot() {
    try {
      fs.accessSync(path.join(appRoot, 'public', 'index.html'));
      fs.accessSync(path.join(appRoot, 'app', 'desktop', 'main.cjs'));
      return '';
    } catch {
      return `找不到应用目录（${appRoot}），已停止安装。`;
    }
  }

  function apply(file, { allowSame = false } = {}) {
    if (!app.isPackaged) {
      return { ok: false, error: '开发模式不会改动安装目录；请在安装版里使用离线更新包。' };
    }
    const rootProblem = checkAppRoot();
    if (rootProblem) return { ok: false, error: rootProblem };
    const report = inspect(file);
    if (!report.ok) return report;
    if (!report.newer && !(allowSame && report.same)) {
      return { ok: false, error: report.older ? '这个包比当前版本旧，已停止安装。' : '这个包和当前版本相同。' };
    }

    const buffer = fs.readFileSync(String(file));
    const { manifest, files } = readManifest(buffer);
    const list = Array.isArray(manifest.files) ? manifest.files : [];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(backupRoot(), `${currentVersion()}-${stamp}`);
    const written = [];
    const skipped = [];
    const backups = [];

    try {
      for (const entry of list) {
        const rel = safeRelative(entry.path);
        const data = files.get(rel);
        if (!rel || !data) throw new Error(`补丁内容缺失：${entry.path}`);
        const target = path.join(appRoot, ...rel.split('/'));
        if (entry.sha256 && sha256(data) !== String(entry.sha256).toLowerCase()) {
          throw new Error(`校验失败：${rel}`);
        }
        let existing = null;
        try { existing = fs.readFileSync(target); } catch { existing = null; }
        const payload = payloadFor(rel, data, existing);
        const digest = sha256(payload);
        if (existing && sha256(existing) === digest) {
          skipped.push(rel);
          continue;
        }
        if (existing) {
          const backup = path.join(backupDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.writeFileSync(backup, existing);
          backups.push(rel);
        }
        writeAtomic(target, payload);
        written.push(rel);
      }
    } catch (error) {
      return { ok: false, error: `安装中断：${error?.message || error}`, written, backupDir };
    }

    writeState({
      version: normalizeVersion(manifest.version)?.text || '',
      installedAt: new Date().toISOString(),
      files: written.length,
      backupDir: backups.length ? backupDir : '',
      source: 'offline-package',
    });
    if (backups.length) pruneBackups();
    return {
      ok: true,
      version: normalizeVersion(manifest.version)?.text || '',
      written: written.length,
      skipped: skipped.length,
      backupDir: backups.length ? backupDir : '',
    };
  }

  async function pick() {
    const window = getWindow?.();
    const options = {
      title: '选择离线更新包',
      properties: ['openFile'],
      filters: [{ name: 'Anemone Echo 更新包', extensions: ['zip', 'aepatch'] }],
    };
    const result = window && !window.isDestroyed()
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths?.length) return { ok: false, canceled: true, file: '' };
    const file = result.filePaths[0];
    return { ok: true, file, report: inspect(file) };
  }

  function relaunch() {
    setImmediate(() => {
      app.relaunch();
      app.exit(0);
    });
    return { ok: true };
  }

  return {
    check,
    download,
    pick,
    inspect,
    apply,
    relaunch,
    currentVersion,
    compareVersions,
    paths: { appRoot },
  };
}

module.exports = { createUpdater, compareVersions, normalizeVersion, safeRelative, PATCH_FORMAT, MANIFEST_NAME };
