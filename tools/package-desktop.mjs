import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = path.join(root, 'app', 'desktop', 'node_modules', 'electron', 'dist');
const { version, productName } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const executable = `${productName}.exe`;

function copyTree(source, destination, exclusions = []) {
  return new Promise((resolve, reject) => {
    const child = spawn('robocopy.exe', [source, destination, '/E', '/XJ', '/MT:16', '/R:1', '/W:1',
      '/NFL', '/NDL', '/NP', '/NJH', '/NJS', ...exclusions], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== null && code < 8) resolve();
      else reject(new Error(`Robocopy failed (${code}): ${source}`));
    });
  });
}

async function copyLyricsSeed(destination) {
  const filename = 'lyrics-overrides.json';
  const source = path.join(root, 'data', filename);
  const dataDir = path.join(destination, 'data');
  await mkdir(dataDir, { recursive: true });
  try {
    await copyFile(source, path.join(dataDir, filename));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function build() {
  if (process.platform !== 'win32') throw new Error('This build requires Windows.');
  const destination = path.resolve(process.argv[2] || path.join(root, 'dist', `${productName} ${version}`));
  await mkdir(path.dirname(destination), { recursive: true });
  const parent = await realpath(path.dirname(destination));
  const target = path.join(parent, path.basename(destination));
  try {
    await access(target);
    throw new Error(`Choose a new destination. The existing folder will be left in place: ${target}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await access(path.join(runtime, 'electron.exe'));
  await access(path.join(root, 'public', 'styles', 'echo.css'));
  const staging = path.join(parent, `.${path.basename(target)}-${randomUUID()}.staging`);
  const resources = path.join(staging, 'resources', 'app');
  const desktop = path.join(resources, 'app', 'desktop');
  await mkdir(staging);
  console.log(`Copying Electron and local assets into ${staging}`);
  try {
    await copyTree(runtime, staging, ['/XF', 'default_app.asar']);
    await rename(path.join(staging, 'electron.exe'), path.join(staging, executable));
    // Renaming electron.exe keeps Electron's own icon; stamp ours (+ version strings).
    const iconPatch = spawnSync(process.execPath, [
      path.join(root, 'tools', 'icon-patch', 'apply-icon.mjs'),
      path.join(staging, executable),
      path.join(root, 'app', 'desktop', 'icon.ico'),
      productName,
      version,
    ], { stdio: 'inherit', windowsHide: true });
    if (iconPatch.status !== 0) console.warn('  ! icon patch failed; exe keeps the Electron icon');
    await mkdir(desktop, { recursive: true });
    // 补齐新角色用的外部资源：本机已经准备好的 Python 依赖库与 AssetStudio 一并带上，
    // 换一台机器装完就能直接扫描 + 补齐（没有就跳过，应用会在面板里提示缺什么）。
    const optionalTrees = [
      [path.join(root, '.cache', 'pylib'), path.join(resources, 'app', '.cache', 'pylib')],
      [path.join(root, '.cache', 'tools', 'assetstudio'), path.join(resources, 'app', '.cache', 'tools', 'assetstudio')],
    ].filter(([from]) => existsSync(from));
    // 原生高保真音频引擎（WASAPI 独占 / ASIO / DSD）：渲染层按
    // <resources>/audio-engine 找它，所以必须落在 resources 这一层，
    // 不能放进 resources/app 里。缺了不影响普通播放，只是那一档用不了——
    // 但要在构建日志里说明白，别再一次静默漏掉。
    const engineSource = path.join(root, 'resources', 'audio-engine');
    const engineFiles = existsSync(engineSource)
      ? (await readdir(engineSource, { withFileTypes: true })).filter((entry) => entry.isFile() && !entry.name.endsWith('.md'))
      : [];
    const hasEngine = engineFiles.length > 0;
    if (hasEngine) {
      console.log(`  + audio-engine: ${engineFiles.length} 个文件`);
    } else {
      console.warn('  ! resources/audio-engine 里没有引擎文件：高保真音频引擎（WASAPI 独占/ASIO/DSD）不会进包');
    }
    await Promise.all([
      copyTree(path.join(root, 'public'), path.join(resources, 'public')),
      copyLyricsSeed(resources),
      ...optionalTrees.map(([from, to]) => copyTree(from, to, ['/XF', 'as.zip'])),
      ...(hasEngine ? [copyTree(engineSource, path.join(staging, 'resources', 'audio-engine'))] : []),
      copyTree(path.join(root, 'app', 'pet'), path.join(resources, 'app', 'pet')),
      copyTree(path.join(root, 'app', 'netease'), path.join(resources, 'app', 'netease')),
      copyTree(path.join(root, 'app', 'qq'), path.join(resources, 'app', 'qq')),
      copyTree(path.join(root, 'app', 'import'), path.join(resources, 'app', 'import')),
      copyTree(path.join(root, 'app', 'desktop'), desktop, ['/XD', 'node_modules']),
      // QQ 音乐本地 API 与它的依赖树：整个根 node_modules 只有这一个包和它的传递依赖。
      ...(existsSync(path.join(root, 'node_modules'))
        ? [copyTree(path.join(root, 'node_modules'), path.join(resources, 'node_modules'), ['/XD', '.bin', '.cache'])]
        : []),
      copyFile(path.join(root, 'app', 'library.mjs'), path.join(resources, 'app', 'library.mjs')),
      copyFile(path.join(root, 'app', 'game-sync.mjs'), path.join(resources, 'app', 'game-sync.mjs')),
      copyFile(path.join(root, 'app', 'persona-store.mjs'), path.join(resources, 'app', 'persona-store.mjs')),
      writeFile(path.join(resources, 'package.json'), JSON.stringify({
        name: 'anemone-echo', productName, version, private: true, type: 'module', main: 'app/desktop/main.cjs',
      }, null, 2) + '\n'),
    ]);
    await access(path.join(resources, 'public', 'assets', 'memento', 'characters.json'));
    // Both paths are direct children of the same verified absolute parent.
    await rename(staging, target);
  } catch (error) {
    throw new Error(`Build failed. Partial files are in ${staging}`, { cause: error });
  }
  console.log(path.join(target, executable));
}

await build();
