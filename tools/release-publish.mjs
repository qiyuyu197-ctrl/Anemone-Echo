// 发布 2.7.2：建 release → 传分卷 → 删旧版。
// 需要环境变量 GH_TOKEN（GitHub PAT，repo 权限）。
//
// 用法：
//   $env:GH_TOKEN='ghp_xxx'; node tools/release-publish.mjs
// 可选：
//   GH_TAG=v2.7.2  GH_OLD_TAGS=v2.5.4  GH_DIR=dist\Anemone Echo 2.7.2 安装包
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const token = process.env.GH_TOKEN || '';
const owner = process.env.GH_OWNER || 'qiyuyu197-ctrl';
const repo = process.env.GH_REPO || 'Anemone-Echo';
const tag = process.env.GH_TAG || 'v2.8.1';
const name = process.env.GH_NAME || `Anemone Echo ${tag.replace(/^v/, '')} · 银莲花回旋`;
const oldTags = (process.env.GH_OLD_TAGS || 'v2.5.2,v2.5.4,v2.7.2,v2.7.5,v2.7.6,v2.7.7').split(',').map((s) => s.trim()).filter(Boolean);
const dir = process.env.GH_DIR || path.join('dist', 'Anemone Echo 2.8.1 安装包');
const API = 'https://api.github.com';

/** 流式算 sha256，别把 1.8 GB 一次读进内存。 */
async function sha256File(file) {
  const { createReadStream } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file, { highWaterMark: 8 << 20 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  return hash.digest('hex');
}

if (!token) {
  console.error('GH_TOKEN missing：需要带 repo 权限的 GitHub PAT 才能创建/删除 release。');
  process.exit(1);
}

const api = async (p, { method = 'GET', body, raw = false } = {}) => {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Anemone-Echo-Publisher',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body,
  });
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 200)}`);
  return raw ? text : (text ? JSON.parse(text) : null);
};

// 2) 建新 release（已存在则复用）
let release = await api(`/repos/${owner}/${repo}/releases/tags/${tag}`);
if (!release) {
  // 优先用专门的发布说明（GH_NOTES / 仓库根 RELEASE.md / dist/update/RELEASE.md），
  // 没有就退回安装说明，至少别让 release 页面空着。
  const noteCandidates = [process.env.GH_NOTES, path.join('RELEASE.md'), path.join('dist', 'update', 'RELEASE.md')].filter(Boolean);
  const noteFile = noteCandidates.find((file) => existsSync(file));
  const body = noteFile ? readFileSync(noteFile, 'utf8') : readFileSync(path.join(dir, '安装说明.txt'), 'utf8');
  release = await api(`/repos/${owner}/${repo}/releases`, {
    method: 'POST',
    body: JSON.stringify({ tag_name: tag, name, body, draft: false, prerelease: false }),
  });
  console.log(`已创建 release ${tag}（id ${release.id}）`);
} else {
  console.log(`release ${tag} 已存在（id ${release.id}），继续上传`);
}

// 3) 上传分卷（curl，单文件上限 2GB）
const rename = { '安装说明.txt': 'INSTALL.txt' };
const assets = ['Anemone-Echo-Setup.exe', 'payload.001', 'payload.002', 'payload.003', 'payload.004', '安装说明.txt'];
// 更新器要的两个文件（tools/build-patch.mjs 生成）：缺了就跳过，
// 应用侧仍然能"检查到新版本"，只是没有在线补丁可下。
const patchDir = process.env.GH_PATCH_DIR || path.join('dist', 'update');
const patchManifest = path.resolve(patchDir, 'update.json');
if (existsSync(patchManifest)) {
  const manifest = JSON.parse(readFileSync(patchManifest, 'utf8'));
  assets.push(patchManifest);
  if (manifest?.package?.name) assets.push(path.resolve(patchDir, manifest.package.name));
}
const uploadOne = (file, uploadName) => new Promise((resolve) => {
  const child = spawn('curl.exe', [
    '-sS', '-X', 'POST',
    '-H', `Authorization: Bearer ${token}`,
    '-H', 'Content-Type: application/octet-stream',
    '-H', 'User-Agent: Anemone-Echo-Publisher',
    '--data-binary', `@${file}`,
    `https://uploads.github.com/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(uploadName)}`,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.once('exit', (code) => resolve({ code, out }));
});

for (const asset of assets) {
  // 补丁文件给的是完整路径（在 dist/update 下），其余是安装包目录里的文件名。
  const absolute = path.isAbsolute(asset);
  const local = absolute ? asset : path.join(dir, asset);
  if (!existsSync(local)) { console.log(`跳过（缺失）${asset}`); continue; }
  const uploadName = rename[asset] || (absolute ? path.basename(asset) : asset);
  const size = statSync(local).size;
  const fresh = await api(`/repos/${owner}/${repo}/releases/${release.id}`);
  const existing = (fresh.assets || []).find((a) => a.name === uploadName);
  // 比大小不够：同一次发版里换了内容、大小没变的文件会被误判成"已上传"。
  // GitHub 现在给每个附件算 sha256（digest），有它就对内容；没有才退回比大小。
  let same = false;
  if (existing && existing.state === 'uploaded' && existing.size === size) {
    if (existing.digest && /^sha256:[0-9a-f]{64}$/.test(existing.digest)) {
      const localDigest = await sha256File(local);
      same = existing.digest === `sha256:${localDigest}`;
      if (!same) console.log(`内容已变化，重新上传：${uploadName}`);
    } else {
      same = true;
    }
  }
  if (same) {
    console.log(`已在上传过：${uploadName}`);
    continue;
  }
  if (existing) await api(`/repos/${owner}/${repo}/releases/assets/${existing.id}`, { method: 'DELETE' }).catch(() => {});
  let ok = false;
  for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
    console.log(`上传 ${uploadName}（${(size / 1048576).toFixed(0)} MB，第 ${attempt} 次）…`);
    const result = await uploadOne(local, uploadName);
    ok = result.code === 0 && /"state"/.test(result.out);
    if (!ok) console.log('  失败：', result.out.slice(0, 160));
  }
  if (!ok) throw new Error(`上传失败：${uploadName}`);
}

// 4) 安装说明已经在上传时改名成 INSTALL.txt，不再在安装包目录里复制一份副本
//    （旧流程会生成「安装说明.keep.txt」，属于没人用的垃圾文件，已去掉）。

// 5) 新版上传成功之后，才动手删旧版（上传失败时旧包还在）
for (const old of oldTags) {
  const existing = await api(`/repos/${owner}/${repo}/releases/tags/${old}`);
  if (!existing) { console.log(`旧 release ${old} 不存在，跳过`); continue; }
  await api(`/repos/${owner}/${repo}/releases/${existing.id}`, { method: 'DELETE' });
  console.log(`已删除旧 release ${old}（id ${existing.id}）`);
  await api(`/repos/${owner}/${repo}/git/refs/tags/${old}`, { method: 'DELETE' }).catch(() => {});
}

console.log(`完成：https://github.com/${owner}/${repo}/releases/tag/${tag}`);
