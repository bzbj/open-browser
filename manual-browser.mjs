import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDevelopmentBuild } from './build-profile.mjs';
import { stateDir } from './paths.mjs';
import { persistentEngineExecutable } from './native-browser-config.mjs';
import { chromiumPrivacyArgs } from './privacy-config.mjs';

// Human-only desktop entry. No service, control extension, shared tabs or
// command-line navigation. Chromium owns this profile for its entire lifetime.
export async function manualBrowserArgs(root, {gmail = false} = {}) {
  const profile = path.join(root, 'manual-browser-profile');
  await mkdir(profile, {recursive:true, mode:0o700});
  if (!(await lstat(profile)).isDirectory()) throw new Error('Invalid manual profile directory');
  return ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-sync', ...chromiumPrivacyArgs(), gmail ? 'https://mail.google.com/' : 'chrome://newtab/'];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const gmail = args.length === 1 && args[0] === '--gmail';
  const manual = args.length === 1 && args[0] === '--manual';
  if (process.platform !== 'darwin' || !(manual || gmail || (isDevelopmentBuild && !args.length)))
    throw new Error('Manual browsing requires an explicit macOS manual launch');
  const executable = await persistentEngineExecutable();
  const browser = spawn(executable, await manualBrowserArgs(stateDir, {gmail}), {stdio:'ignore', detached:true});
  await once(browser, 'spawn');
  browser.unref();
}
