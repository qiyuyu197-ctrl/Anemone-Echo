// Package the split installer into a Desktop folder:
//   安装 Anemone Echo.exe   (bootstrapper, ~19 KB)
//   payload.001, payload.002, …   (ZIP64 slices, each < 4 GB)
//   安装说明.txt
// Windows refuses to load an EXE larger than 4 GB, so the payload cannot live
// inside the setup executable — it is split instead.
import { copyFileSync, existsSync, mkdirSync, openSync, readSync, statSync, writeSync, closeSync, rmSync } from 'node:fs';
import path from 'node:path';

const [payloadZip, stub, outDir, versionArg] = process.argv.slice(2);
// 切片大小：GitHub Release 的单个附件上限是 2 GB，所以统一切成 1.8 GB。
// 安装端会把 payload.* 按文件名顺序拼成一条流，切几片都行。
const PART_SIZE = 1_800_000_000;

if (!payloadZip || !existsSync(payloadZip)) {
  console.error(`payload zip not found: ${payloadZip}`);
  process.exit(1);
}
if (!stub || !existsSync(stub)) {
  console.error(`stub not found: ${stub}`);
  process.exit(1);
}
if (!outDir) {
  console.error('usage: pack-installer.mjs <payload.zip> <setup-stub.exe> <outDir>');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// GitHub 会把附件名里的空格换成点（"安装 Anemone Echo.exe" → "Anemone.Echo.exe"），
// 所以统一用不含空格的名字，本地和 Release 完全一致。
copyFileSync(stub, path.join(outDir, 'Anemone-Echo-Setup.exe'));

const total = statSync(payloadZip).size;
const parts = Math.ceil(total / PART_SIZE);
const fd = openSync(payloadZip, 'r');
const buffer = Buffer.allocUnsafe(8 << 20);
let offset = 0;
const slices = [];
for (let index = 0; index < parts; index += 1) {
  const name = `payload.${String(index + 1).padStart(3, '0')}`;
  const target = path.join(outDir, name);
  const out = openSync(target, 'w');
  const remaining = Math.min(PART_SIZE, total - offset);
  let written = 0;
  while (written < remaining) {
    const want = Math.min(buffer.length, remaining - written);
    const read = readSync(fd, buffer, 0, want, offset + written);
    if (read <= 0) break;
    writeSync(out, buffer, 0, read);
    written += read;
  }
  closeSync(out);
  slices.push({ name, bytes: written });
  offset += written;
}
closeSync(fd);

const appVersion = versionArg || (String(payloadZip).match(/(\d+\.\d+\.\d+)/) || [])[1] || '';
const readme = [
  `Anemone Echo ${appVersion} · 银莲花回旋`,
  '',
  '安装方法',
  '  1. 把全部文件（Anemone-Echo-Setup.exe + payload.001…）放在同一个文件夹里；',
  '  2. 双击 Anemone-Echo-Setup.exe；',
  '  3. 选择安装位置（默认 %LOCALAPPDATA%\\Programs\\Anemone Echo），点「安装」；',
  '  4. 装完会在桌面和开始菜单自动创建快捷方式。',
  '',
  '注意',
  `  · 安装数据分成了 ${slices.length} 个分卷（payload.001…），必须和 Setup 放在同一个文件夹，不要单独移动或改名。`,
  '  · 需要约 12 GB 空闲空间（安装包 5.8 GB + 安装后 5.8 GB）。',
  '  · 卸载：开始菜单 →「卸载 Anemone Echo」，或删除安装目录。你的聊天记录与设定保存在 %APPDATA%\\Anemone Echo。',
  '',
  '没有语音引擎的电脑',
  '  角色原声、Live2D、歌曲、回忆、对话全部可用；只有「用她的声音朗读任意文字」需要本机装一套',
  '  GPT-SoVITS。装好后在「设置 → 语音」里填引擎目录，或留空让程序自己找。',
  '',
].join('\r\n');
const readmeFd = openSync(path.join(outDir, '安装说明.txt'), 'w');
writeSync(readmeFd, readme);
closeSync(readmeFd);

const sum = slices.reduce((acc, item) => acc + item.bytes, 0);
if (sum !== total) {
  console.error(`slice total mismatch: ${sum} != ${total}`);
  process.exit(1);
}
console.log(JSON.stringify({
  outDir,
  totalGB: +(total / 1073741824).toFixed(2),
  parts: slices.map((item) => `${item.name} ${(item.bytes / 1073741824).toFixed(2)}GB`),
}, null, 1));
