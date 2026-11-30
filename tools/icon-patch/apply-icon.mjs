// Sets the icon (and optionally the version strings) of a Windows exe.
// Electron's electron.exe keeps its own icon when renamed, so packaging runs
// this on the renamed copy. Uses a vendored copy of `resedit` (MIT) so no
// native tooling or network access is needed.
//
// usage: node tools/icon-patch/apply-icon.mjs <exe> <icon.ico> [productName] [version]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

async function loadResEdit() {
  const entry = pathToFileURL(path.join(HERE, 'node_modules', 'resedit', 'dist', 'index.js')).href;
  return import(entry);
}

const [exePath, iconPath, productName = 'Anemone Echo', version = ''] = process.argv.slice(2);
if (!exePath || !iconPath) {
  console.error('usage: apply-icon.mjs <exe> <icon.ico> [productName] [version]');
  process.exit(2);
}
for (const [label, file] of [['exe', exePath], ['icon', iconPath]]) {
  if (!fs.existsSync(file)) {
    console.error(`missing ${label}: ${file}`);
    process.exit(2);
  }
}

const ResEdit = await loadResEdit();

const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));

const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const targets = groups.length ? groups.map((group) => group.id) : [1];
for (const id of targets) {
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    id,
    1033,
    iconFile.icons.map((item) => item.data),
  );
}

// Product/file description so Explorer's properties panel is not "Electron".
try {
  const infos = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  for (const info of infos) {
    const langs = info.getAllLanguagesForStringValues();
    const lang = langs.length ? langs[0] : { lang: 1033, codepage: 1200 };
    info.setStringValues(lang, {
      ProductName: productName,
      FileDescription: productName,
      InternalName: productName.replace(/\s+/g, ''),
      OriginalFilename: path.basename(exePath),
      LegalCopyright: productName,
    });
    if (version) {
      const parts = version.split('.').map((n) => Number(n)).filter((n) => Number.isFinite(n));
      while (parts.length < 4) parts.push(0);
      info.setFileVersion(parts[0], parts[1], parts[2], parts[3]);
      info.setProductVersion(parts[0], parts[1], parts[2], parts[3]);
    }
    info.outputToResourceEntries(res.entries);
  }
} catch (error) {
  console.warn(`version info skipped: ${error.message}`);
}

res.outputResource(exe);
const buffer = Buffer.from(exe.generate());
fs.writeFileSync(exePath, buffer);
console.log(JSON.stringify({ exe: exePath, iconGroups: targets, bytes: buffer.length }));
