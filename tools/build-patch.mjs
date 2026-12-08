#!/usr/bin/env node
/**
 * 生成离线更新包（Anemone Echo patch）
 *
 * 产物（默认在 dist/update/ 下）：
 *   Anemone-Echo-patch-<version>.zip   补丁包本体：manifest.json + 需要覆盖的文件
 *   update.json                        发布清单：版本、包名、大小、sha256、更新说明
 *
 * 只打包代码与界面资源（app/、public/*.html、public/src、public/styles、
 * public/vendor、package.json），不含 public/assets 那几 GB 素材。
 *
 * 用法：
 *   node tools/build-patch.mjs                     # 按 package.json 的版本打包
 *   node tools/build-patch.mjs --out dist\update   # 指定输出目录
 *   node tools/build-patch.mjs --version 2.8.3 --notes "修复白屏"
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { writeZip, crc32 } = require('../app/desktop/zip.cjs');

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

/** 参与补丁的目录/文件白名单：相对仓库根。 */
const INCLUDE = [
  'package.json',
  'public/index.html',
  'public/dock.html',
  'public/pet.html',
  'public/settings.html',
  'public/player-window.html',
  'public/playlist-window.html',
  'public/manifest.webmanifest',
  'public/src',
  'public/styles',
  'public/vendor',
  'app/desktop',
];

/** 这些是构建产物或本机状态，永远不进补丁。 */
const EXCLUDE_DIRS = new Set(['node_modules', '.cache', '.git', '__pycache__']);
const EXCLUDE_EXT = new Set(['.map', '.log', '.pdb']);
const EXCLUDE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function parseArgs(argv) {
  const args = { out: path.join(root, 'dist', 'update'), version: '', notes: '', notesFile: '', strict: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--out') args.out = path.resolve(argv[++i] || args.out);
    else if (key === '--version') args.version = argv[++i] || '';
    else if (key === '--notes') args.notes = argv[++i] || '';
    else if (key === '--notes-file') args.notesFile = argv[++i] || '';
    else if (key === '--strict') args.strict = true;
  }
  return args;
}

async function walk(relative, out) {
  const absolute = path.join(root, relative);
  let info;
  try { info = await stat(absolute); } catch { return; }
  if (info.isFile()) {
    const name = path.basename(relative);
    if (EXCLUDE_NAMES.has(name)) return;
    if (EXCLUDE_EXT.has(path.extname(relative).toLowerCase())) return;
    out.push(relative.split(path.sep).join('/'));
    return;
  }
  const entries = await readdir(absolute, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory() && EXCLUDE_DIRS.has(entry.name)) continue;
    await walk(path.join(relative, entry.name), out);
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 更新说明：优先 --notes-file，其次仓库根的 RELEASE.md。 */
async function readNotes() {
  const candidate = args.notesFile || path.join(root, 'RELEASE.md');
  try {
    const text = await readFile(candidate, 'utf8');
    return text.trim().slice(0, 4000);
  } catch {
    return '';
  }
}

const args = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const version = (args.version || pkg.version || '').replace(/^v/i, '');
if (!/^\d+\.\d+\.\d+/.test(version)) {
  console.error(`版本号不合法：${version || '(空)'}`);
  process.exit(1);
}

const files = [];
for (const entry of INCLUDE) await walk(entry, files);
files.sort();

const entries = [];
const manifestFiles = [];
let rawBytes = 0;
for (const rel of files) {
  const buffer = await readFile(path.join(root, ...rel.split('/')));
  rawBytes += buffer.length;
  manifestFiles.push({ path: rel, size: buffer.length, sha256: sha256(buffer) });
  // 已经压缩过的（图片/字体）直接 store，其余 deflate。
  const store = /\.(png|jpe?g|webp|gif|ico|woff2?|mp[34]|ogg|m4a|zip)$/i.test(rel);
  entries.push({ name: rel, data: buffer, method: store ? 'store' : 'deflate' });
}

const notes = args.notes
  || (await readNotes())
  || `Anemone Echo ${version} 更新补丁`;
const manifest = {
  format: 'anemone-patch',
  version,
  builtAt: new Date().toISOString(),
  notes,
  files: manifestFiles,
};
const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
const zip = writeZip([
  { name: 'manifest.json', data: manifestBuffer },
  ...entries,
], { comment: `Anemone Echo patch ${version}` });

await mkdir(args.out, { recursive: true });
const zipName = `Anemone-Echo-patch-${version}.zip`;
const zipPath = path.join(args.out, zipName);
await writeFile(zipPath, zip);

const releaseManifest = {
  format: 'anemone-release',
  version,
  notes,
  builtAt: manifest.builtAt,
  package: {
    name: zipName,
    size: zip.length,
    sha256: sha256(zip),
    crc32: crc32(zip).toString(16),
  },
  files: manifestFiles.length,
  sourceBytes: rawBytes,
};
const manifestPath = path.join(args.out, 'update.json');
await writeFile(manifestPath, `${JSON.stringify(releaseManifest, null, 2)}\n`, 'utf8');

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
console.log(`版本 ${version}`);
console.log(`文件 ${manifestFiles.length} 个（源 ${mb(rawBytes)}）`);
console.log(`补丁 ${zipPath} · ${mb(zip.length)}`);
console.log(`清单 ${manifestPath}`);
console.log(`sha256 ${releaseManifest.package.sha256}`);
