import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../mcp-server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const packageInfo = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
// npm omits package-lock.json from distributed tarballs.
const lock = await readFile(path.join(root, 'package-lock.json'), 'utf8').then(JSON.parse)
  .catch(error => { if (error.code !== 'ENOENT') throw error; });
const manifest = JSON.parse(await readFile(path.join(root, 'browser-extension/manifest.json'), 'utf8'));
const consoleManifest = JSON.parse(await readFile(path.join(root, 'browser-extension/console/manifest.json'), 'utf8'));
const plist = await readFile(path.join(root, 'desktop/Info.plist'), 'utf8');
const expected = packageInfo.version;
const client = new Client({name:'release-check', version:expected});
const server = createMcpServer();
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const versions = {...(lock && {lock:lock.version, lockedPackage:lock.packages?.['']?.version}), extension:manifest.version, newTab:consoleManifest.version,
    macOS:plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1],
    mcp:client.getServerVersion()?.version};
  for (const [source, version] of Object.entries(versions)) {
    if (version !== expected) throw new Error(`Version mismatch: package=${expected}, ${source}=${version}`);
  }
} finally {
  await client.close();
  await server.close();
}
console.log(`open-browser version ${expected} is consistent`);
