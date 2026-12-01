// Upload the installer assets to the GitHub release, one at a time, with retries.
// GitHub caps a single asset at 2 GB, so payload.00x parts stay under 1.8 GB.
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';

const token = process.env.GH_TOKEN || '';
const tag = process.env.GH_TAG || 'v2.5.1';
const owner = process.env.GH_OWNER || 'qiyuyu197-ctrl';
const repo = process.env.GH_REPO || 'Anemone-Echo';
const dir = process.env.GH_DIR || 'D:\\Anemone-Echo\\dist\\release';
const API = 'https://api.github.com';
const UPLOAD = 'https://uploads.github.com';

if (!token) {
  console.error('GH_TOKEN missing');
  process.exit(1);
}

const api = async (path, { method = 'GET', body } = {}) => {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'Anemone-Echo-Publisher',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
};

const run = (args, timeout = 7_200_000) => new Promise((resolve) => {
  const child = spawn('curl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let err = '';
  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* already gone */ }
    resolve({ code: 124, out, err: 'timeout' });
  }, timeout);
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.once('exit', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  child.once('error', (error) => { clearTimeout(timer); resolve({ code: -1, out, err: error.message }); });
});

// A draft release is not reachable through /releases/tags/<tag>, so when the
// caller knows the release id (draft workflow) it is addressed directly.
const releaseId = process.env.GH_RELEASE_ID || '';
const release = releaseId
  ? await api(`/repos/${owner}/${repo}/releases/${releaseId}`)
  : await api(`/repos/${owner}/${repo}/releases/tags/${tag}`);

const assets = ['Anemone-Echo-Setup.exe', 'payload.001', 'payload.002', 'payload.003', 'payload.004', 'INSTALL.txt'];
for (const name of assets) {
  const file = `${dir}\\${name}`;
  if (!existsSync(file)) {
    console.log(`skip (missing) ${name}`);
    continue;
  }
  const size = statSync(file).size;
  const existing = (release.assets || []).find((asset) => asset.name === name);
  if (existing && existing.state === 'uploaded' && existing.size === size) {
    console.log(`already uploaded ${name} (${(size / 1048576).toFixed(1)} MB)`);
    continue;
  }
  if (existing) {
    await api(`/repos/${owner}/${repo}/releases/assets/${existing.id}`, { method: 'DELETE' }).catch(() => {});
  }
  let ok = false;
  for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
    const started = Date.now();
    const { code } = await run([
      '-sS', '-m', '7000', '-o', 'NUL', '-w', '%{http_code}',
      '-X', 'POST',
      '-H', `Authorization: Bearer ${token}`,
      '-H', 'User-Agent: Anemone-Echo-Publisher',
      '-H', 'X-GitHub-Api-Version: 2022-11-28',
      '-H', 'Content-Type: application/octet-stream',
      '-H', 'Expect:',
      '--data-binary', `@${file}`,
      `${UPLOAD}/repos/${owner}/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
    ]);
    const seconds = Math.round((Date.now() - started) / 1000);
    if (code === 201) {
      ok = true;
      console.log(`uploaded ${name} (${(size / 1048576).toFixed(1)} MB) in ${seconds}s`);
    } else if (code === 422 || code === 0) {
      // 422 = 同名附件已经存在；0 = curl 没拿到响应，但上传可能已经落盘。
      // 两种情况都去查一次真实状态，别盲目重传 1.7 GB。
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const fresh = await api(releaseId
        ? `/repos/${owner}/${repo}/releases/${releaseId}`
        : `/repos/${owner}/${repo}/releases/tags/${tag}`).catch(() => null);
      const hit = (fresh?.assets || []).find((asset) => asset.name === name);
      if (hit && hit.state === 'uploaded' && hit.size === size) {
        ok = true;
        console.log(`uploaded ${name} (${(size / 1048576).toFixed(1)} MB) in ${seconds}s (verified after ${code})`);
      } else {
        console.log(`attempt ${attempt} failed for ${name}: http=${code} (${seconds}s)`);
        await new Promise((resolve) => setTimeout(resolve, 5000 * attempt));
      }
    } else {
      console.log(`attempt ${attempt} failed for ${name}: http=${code} (${seconds}s)`);
      await new Promise((resolve) => setTimeout(resolve, 5000 * attempt));
    }
  }
  if (!ok) console.log(`GAVE UP ${name}`);
}
console.log('done');
