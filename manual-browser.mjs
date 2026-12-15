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
export async function manualBrowserArgs(root) {
  const profile = path.join(root, 'manual-browser-profile');
  await mkdir(profile, {recursive:true, mode:0o700});
  if (!(await lstat(profile)).isDirectory()) throw new Error('Invalid manual profile directory');
  return ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-sync', ...chromiumPrivacyArgs(), 'chrome://newtab/'];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform !== 'darwin' || !isDevelopmentBuild || process.argv.length !== 2)
    throw new Error('Manual browsing requires the macOS Dev launcher');
  const executable = await persistentEngineExecutable();
  const browser = spawn(executable, await manualBrowserArgs(stateDir), {stdio:'ignore', detached:true});
  await once(browser, 'spawn');
  browser.unref();
}
