// Assemble "Anemone Echo Setup.exe": installer stub + ZIP64 payload + trailer.
// Trailer: "AECHSFX1" (8) + payload offset (8) + payload length (8) = 24 bytes.
import { createReadStream, createWriteStream, existsSync, openSync, readSync, closeSync, statSync, writeSync } from 'node:fs';
import { once } from 'node:events';

const [stub, payload, out] = process.argv.slice(2);
for (const [label, file] of [['stub', stub], ['payload', payload]]) {
  if (!file || !existsSync(file)) {
    console.error(`missing ${label}: ${file}`);
    process.exit(1);
  }
}
if (!out) {
  console.error('usage: assemble-installer.mjs <stub.exe> <payload.zip> <setup.exe>');
  process.exit(1);
}

const stubSize = statSync(stub).size;
const payloadSize = statSync(payload).size;

// Copy stub, then append the payload byte-for-byte.
const copy = async (from, to, flags) => {
  const input = createReadStream(from, { highWaterMark: 8 << 20 });
  const output = createWriteStream(to, { flags, highWaterMark: 8 << 20 });
  input.pipe(output);
  await once(output, 'finish');
};

await copy(stub, out, 'w');
await copy(payload, out, 'a');

const trailer = Buffer.alloc(24);
trailer.write('AECHSFX1', 0, 'ascii');
trailer.writeBigInt64LE(BigInt(stubSize), 8);
trailer.writeBigInt64LE(BigInt(payloadSize), 16);
const fd = openSync(out, 'a');
writeSync(fd, trailer);
closeSync(fd);

const total = statSync(out).size;
if (total !== stubSize + payloadSize + 24) {
  console.error(`size mismatch: ${total} != ${stubSize + payloadSize + 24}`);
  process.exit(1);
}
// Read the trailer back to prove it is where the installer expects it.
const check = Buffer.alloc(24);
const rfd = openSync(out, 'r');
readSync(rfd, check, 0, 24, total - 24);
closeSync(rfd);
if (check.toString('ascii', 0, 8) !== 'AECHSFX1') {
  console.error('trailer magic mismatch');
  process.exit(1);
}
const offset = Number(check.readBigInt64LE(8));
const length = Number(check.readBigInt64LE(16));
console.log(JSON.stringify({
  out,
  totalGB: +(total / 1073741824).toFixed(2),
  stubKB: Math.round(stubSize / 1024),
  payloadGB: +(payloadSize / 1073741824).toFixed(2),
  offsetOk: offset === stubSize,
  lengthOk: length === payloadSize,
}));
