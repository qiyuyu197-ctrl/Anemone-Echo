// Copy the audio engine into the app tree with the vendor name removed from
// file names and from the load-path strings, WITHOUT touching shared literals.
//
// Rule: only patch a match that is a complete C string — the byte before it and
// the byte right after it must be NUL. The compiler merges identical literals and
// reuses suffixes, so a blind replace can splice two neighbouring strings together.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error('usage: node redact-engine.mjs <srcDir> <dstDir>'); process.exit(1); }

const RENAME = {
  'twilight-audio-engine.dll': 'anemone-audio-engine.dll',
  'libtwilight-soxr.dll': 'libanemone-soxr.dll',
  'twilight_audio_node.node': 'anemone_audio_node.node',
  'twilight-asio-helper.exe': 'anemone-asio-helper.exe',
  'twilight-asio-helper-x86.exe': 'anemone-asio-helper-x86.exe',
  'twilight-crash-helper.exe': 'anemone-crash-helper.exe',
  'twilight-crash-helper-x86.exe': 'anemone-crash-helper-x86.exe',
  'twilight-vst3-host.exe': 'anemone-vst3-host.exe',
  'twilight-vst3-scanner.exe': 'anemone-vst3-scanner.exe',
  'README.twilight.md': 'README.soxr.md',
};
const DROP = new Set(['twilight_smtc_node.node', 'CMakeLists.txt']);

// Load-path and helper names first: those must be patched for the engine to run.
// Display strings come last and are applied only when they are standalone.
const STRINGS = [
  ['twilight-audio-engine.dll', 'anemone-audio-engine.dll'],
  ['libtwilight-soxr.dll', 'libanemone-soxr.dll'],
  ['twilight_audio_node.node', 'anemone_audio_node.node'],
  ['twilight-asio-helper.exe', 'anemone-asio-helper.exe'],
  ['twilight-asio-helper-x86.exe', 'anemone-asio-helper-x86.exe'],
  ['twilight-crash-helper.exe', 'anemone-crash-helper.exe'],
  ['twilight-crash-helper-x86.exe', 'anemone-crash-helper-x86.exe'],
  ['twilight-vst3-host.exe', 'anemone-vst3-host.exe'],
  ['twilight-vst3-scanner.exe', 'anemone-vst3-scanner.exe'],
  ['Twilight Bridge', 'Anemone Bridge'],
  ['Twilight AutoMix', 'Anemone AutoMix'],
  ['TwilightDiagnostics', 'AudioDiagnostics'],
  ['twilight-sacd', 'anemone-sacd'],
];
for (const [from, to] of STRINGS) {
  if (Buffer.byteLength(to) > Buffer.byteLength(from)) throw new Error(`longer replacement: ${from} → ${to}`);
}

function patchDelimited(buf, from, to, wide) {
  const needle = wide ? Buffer.from(from, 'utf16le') : Buffer.from(from, 'latin1');
  const unit = wide ? 2 : 1;
  let hits = 0;
  let skipped = 0;
  let i = -1;
  while ((i = buf.indexOf(needle, i + 1)) >= 0) {
    // Must be the *start* of a C string: the byte right after it is NUL, and the
    // byte before it is not printable text (otherwise it is a suffix of a longer
    // literal and writing here would splice that neighbour).
    const afterNul = i + needle.length + unit <= buf.length
      ? buf.readUIntLE(i + needle.length, unit) === 0
      : false;
    const beforeByte = i >= unit ? buf.readUIntLE(i - unit, unit) : 0;
    const beforePrintable = beforeByte >= 0x20 && beforeByte <= 0x7e;
    if (!afterNul || beforePrintable) { skipped += 1; continue; }
    buf.fill(0, i, i + needle.length);
    buf.write(to, i, wide ? 'utf16le' : 'latin1');
    hits += 1;
    i += needle.length - unit;
  }
  return { hits, skipped };
}

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else out.push({ abs: p, rel: path.relative(base, p) });
  }
  return out;
}

fs.rmSync(dst, { recursive: true, force: true });
const sha = {};
const bytesOf = {};
let total = 0;

for (const f of walk(src)) {
  const base = path.basename(f.rel);
  if (DROP.has(base)) { console.log('drop ', f.rel); continue; }
  const newRel = path.join(path.dirname(f.rel), RENAME[base] || base);
  const target = path.join(dst, newRel);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  if (/\.(dll|exe|node)$/i.test(base)) {
    const buf = fs.readFileSync(f.abs);
    for (const [from, to] of STRINGS) {
      for (const wide of [false, true]) {
        const { hits, skipped } = patchDelimited(buf, from, to, wide);
        if (hits || skipped) {
          console.log(`${f.rel}: ${from} → ${to} [${wide ? 'utf16' : 'ascii'}] patched ${hits}${skipped ? `, kept ${skipped} (embedded)` : ''}`);
        }
        total += hits;
      }
    }
    fs.writeFileSync(target, buf);
    sha[newRel] = crypto.createHash('sha256').update(buf).digest('hex');
    bytesOf[newRel] = buf.length;
  } else {
    fs.copyFileSync(f.abs, target);
  }
}

const capsPath = path.join(dst, 'audio-capabilities.json');
if (fs.existsSync(capsPath)) {
  const caps = JSON.parse(fs.readFileSync(capsPath, 'utf8'));
  const remap = (name) => RENAME[name] || name;
  if (caps.runtimeObservation?.artifactSha256) {
    const next = {};
    for (const [name, hash] of Object.entries(caps.runtimeObservation.artifactSha256)) {
      const newName = remap(name);
      if (newName in sha) next[newName] = sha[newName];
    }
    caps.runtimeObservation.artifactSha256 = next;
  }
  if (Array.isArray(caps.nativeArtifacts)) {
    caps.nativeArtifacts = caps.nativeArtifacts
      .map((item) => {
        const newPath = remap(item.path);
        if (!(newPath in sha)) return null;
        return { ...item, path: newPath, bytes: bytesOf[newPath], sha256: sha[newPath], imports: (item.imports || []).map(remap) };
      })
      .filter(Boolean);
  }
  caps.generatedAt = new Date().toISOString();
  fs.writeFileSync(capsPath, JSON.stringify(caps, null, 2));
  console.log('rewrote audio-capabilities.json');
}
const identPath = path.join(dst, 'native-build-identities.json');
if (fs.existsSync(identPath)) {
  const ident = JSON.parse(fs.readFileSync(identPath, 'utf8'));
  fs.writeFileSync(identPath, JSON.stringify(ident
    .map((item) => {
      const newName = RENAME[item.binary] || item.binary;
      if (!(newName in sha)) return null;
      return { ...item, binary: newName, artifactId: sha[newName] };
    })
    .filter(Boolean), null, 2));
  console.log('rewrote native-build-identities.json');
}

console.log('\nremaining "twilight" (case-insensitive) per file:');
for (const f of walk(dst)) {
  const buf = fs.readFileSync(f.abs);
  const low = buf.toString('latin1').toLowerCase();
  let n = 0;
  let i = -1;
  while ((i = low.indexOf('twilight', i + 1)) >= 0) n += 1;
  if (n) console.log(`  ${f.rel}: ${n}`);
}
console.log(`\npatched ${total} strings, ${Object.keys(sha).length} binaries`);
