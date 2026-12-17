import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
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
// Chromium can run a cached MV3 script even when getManifest() reports the new release.
const extensionDir = path.join(root, 'browser-extension');
const hash = createHash('sha256');
for (const name of (await readdir(extensionDir)).filter(name => name.endsWith('.js')).sort()) {
  const source = await readFile(path.join(extensionDir, name), 'utf8');
  hash.update(name + '\0' + source.replaceAll('\r\n', '\n') + '\0');
}
const worker = 'worker.js?v=' + hash.digest('hex').slice(0, 16);
if (manifest.background.service_worker !== worker)
  throw new Error('Update browser-extension/manifest.json background.service_worker to ' + worker);
const consoleManifest = JSON.parse(await readFile(path.join(root, 'browser-extension/console/manifest.json'), 'utf8'));
// The Console is a fixed new-tab wrapper. Bumping it for unrelated app
// releases can invalidate Chromium's per-extension keep-current choice.
const consoleId = createHash('sha256').update(Buffer.from(consoleManifest.key, 'base64'))
  .digest('hex').slice(0, 32).replace(/./g, n => String.fromCharCode(97 + parseInt(n, 16)));
if (consoleId !== 'nmmkiajhmdgkdcipihfbfaoempjnfmbh' ||
    consoleManifest.chrome_url_overrides?.newtab !== 'index.html' ||
    consoleManifest.version !== '0.3.5')
  throw new Error('Console identity or version changed. Review new-tab upgrade behavior separately.');
const plist = await readFile(path.join(root, 'desktop/Info.plist'), 'utf8');
const expected = packageInfo.version;
// A same-version application repair still needs a new internal extension build.
if (!manifest.version.startsWith(expected + '.') || !/^[1-9]\d*$/.test(manifest.version.slice(expected.length + 1)))
  throw new Error('Expected an extension build number after ' + expected);
const client = new Client({name:'release-check', version:expected});
const server = createMcpServer();
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const versions = {...(lock && {lock:lock.version, lockedPackage:lock.packages?.['']?.version}), extension:manifest.version_name,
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
