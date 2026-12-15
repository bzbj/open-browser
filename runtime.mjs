import { t } from "./i18n.mjs";
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, readFile, realpath, rename, writeFile, mkdir, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromiumBuild } from './chromium-metadata.mjs';

const engineDir = fileURLToPath(new URL('./.open-browser/engine/', import.meta.url));
function targetArch() {
  return process.env.OPEN_BROWSER_TARGET_ARCH?.trim() || process.arch;
}

export async function engineExecutable() {
  const arch = targetArch();
  if (process.platform === 'darwin' && !['arm64', 'x64'].includes(arch))
    throw new Error(t("macOS engine builds require arm64 or x64."));
  try {
    // Older installations can coexist while a new build is staged.
    const {manifest: name} = chromiumBuild(process.platform, arch);
    const entry = JSON.parse(await readFile(path.join(engineDir, name), 'utf8'));
    const executable = await realpath(path.join(engineDir, entry.executable));
    const relative = path.relative(await realpath(engineDir), executable);
    if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new Error('Invalid engine path');
    return executable;
  } catch {
    throw new Error(t('open-browser engine unavailable. Run npm run browser:install.'));
  }
}

async function verified(file, sha256) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === sha256;
}

async function install() {
  if (process.platform === 'darwin' && targetArch() !== process.arch)
    throw new Error(t("This Node process is {0}. Install the {1} engine on matching macOS hardware or with x64 Node under Rosetta.", process.arch, targetArch()));
  const build = chromiumBuild(process.platform, targetArch());
  const temporary = path.join(engineDir, '.download-' + randomUUID());
  const archive = path.join(temporary, build.archive);
  await mkdir(temporary, { recursive: true });
  try {
    const cached = path.join(engineDir, '../build-cache/portable', build.archive);
    if (await verified(cached, build.sha256).catch(() => false)) {
      await copyFile(cached, archive);
    } else {
      execFileSync('curl', ['--fail', '--location', '--retry', '2', '--output', archive, build.url], { stdio: 'inherit' });
    }
    if (!await verified(archive, build.sha256)) throw new Error('SHA-256 mismatch: ' + build.archive);
    if (process.platform === 'win32')
      execFileSync('tar.exe', ['-xf', archive, '-C', temporary], { stdio: 'inherit' });
    else execFileSync('unzip', ['-q', archive, '-d', temporary], { stdio: 'inherit' });
    const root = path.join(temporary, build.root);
    await realpath(path.join(root, build.executable));
    const destination = path.join(engineDir, build.directory);
    if (process.platform === 'win32') {
      const { brandWindowsIcons } = await import('./desktop/brand-windows-icons.mjs');
      await brandWindowsIcons(root);
    }
    // Keep the old install intact until extraction and branding have succeeded.
    const previous = path.join(temporary, 'previous');
    try { await rename(destination, previous); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await rename(root, destination); }
    catch (error) {
      await rename(previous, destination).catch(() => {});
      throw error;
    }
    const copied = path.join(destination, build.executable);
    const executable = path.relative(engineDir, copied);
    const manifest = path.join(engineDir, build.manifest);
    const temp = manifest + '.' + randomUUID();
    await writeFile(temp, JSON.stringify({ executable, profileVersion: 2 }) + '\n', { flag: 'wx' });
    await rename(temp, manifest);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await install();
}
