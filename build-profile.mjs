import { systemMessage as t } from './system-i18n.mjs';
import { homedir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const allowedProfiles = new Set(['dev', 'stable']);

function packagedProfile() {
  try { return readFileSync(fileURLToPath(new URL('./.open-browser-build-profile', import.meta.url)), 'utf8').trim().toLowerCase(); }
  catch { return undefined; }
}

export const buildProfile = (process.env.OPEN_BROWSER_BUILD_PROFILE || packagedProfile() || 'stable').trim().toLowerCase();

if (!allowedProfiles.has(buildProfile)) {
  throw new Error(t('OPEN_BROWSER_BUILD_PROFILE must be dev or stable'));
}

export const isDevelopmentBuild = buildProfile === 'dev';

export const localDevelopmentBuild = isDevelopmentBuild && !packagedProfile() &&
  process.env.OPEN_BROWSER_LOCAL_DEV === '1';

export const stableSourceBuild = !isDevelopmentBuild && !packagedProfile() &&
  process.env.OPEN_BROWSER_STABLE_SOURCE === '1';

export function scopedBuildRoot(base, profile = buildProfile) {
  if (!allowedProfiles.has(profile)) throw new Error(t('build profile must be dev or stable'));
  return profile === 'dev' ? path.join(base, 'dev') : base;
}

export function profileStateDirectory(id = process.env.OPEN_BROWSER_PROFILE || 'default') {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) throw new Error('invalid_profile');
  const base = scopedBuildRoot(path.resolve(process.env.OPEN_BROWSER_STATE_DIR || path.join(homedir(), '.open-browser')));
  return id === 'default' ? base : path.join(base, 'profiles', id);
}
