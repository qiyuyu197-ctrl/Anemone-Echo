#!/usr/bin/env node
// Optional browser preview. The installed desktop app never starts this server.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLibrary } from './app/library.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const handle = createLibrary({ publicDir: path.join(root, 'public'), dataDir: process.env.ANEMONE_DATA_DIR || path.join(root, 'data'), version });
const port = Number(process.env.ANEMONE_PORT || process.env.PORT || 5290);

createServer(async (incoming, outgoing) => {
  try {
    const method = incoming.method;
    const body = ['GET', 'HEAD'].includes(method) ? undefined : Readable.toWeb(incoming);
    const host = [`127.0.0.1:${port}`, `localhost:${port}`].find((local) => local === incoming.headers.host);
    if (!host || !incoming.url.startsWith('/') || incoming.url.startsWith('//')) {
      outgoing.writeHead(400);
      return outgoing.end();
    }
    const controller = new AbortController();
    outgoing.once('close', () => { if (!outgoing.writableFinished) controller.abort(); });
    const request = new Request(`http://${host}${incoming.url}`, {
      method, headers: incoming.headers, body, duplex: 'half', signal: controller.signal,
    });
    const response = await handle(request);
    if (outgoing.destroyed) { await response.body?.cancel(); return; }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) return outgoing.end();
    const stream = Readable.fromWeb(response.body);
    outgoing.once('close', () => stream.destroy());
    stream.on('error', () => outgoing.destroy());
    stream.pipe(outgoing);
  } catch (error) {
    console.error('[preview]', error);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
}).listen(port, '127.0.0.1', () => console.log(`Anemone Echo preview · http://127.0.0.1:${port}`));
