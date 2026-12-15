import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { wakeExisting } from '../paths.mjs';
import { isDevelopmentBuild } from '../build-profile.mjs';
import { locale } from '../i18n.mjs';

if (await wakeExisting(0)) process.exit(0);

if (process.platform === 'darwin' && !(isDevelopmentBuild && process.env.OPEN_BROWSER_DEV_CHROMIUM)) {
  const bundleName = isDevelopmentBuild ? 'open-browser-dev.app' : process.arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app';
  const bundle = fileURLToPath(new URL('../dist/' + bundleName, import.meta.url));
  if (!existsSync(bundle)) await import('./build.mjs');
  const language = process.env.OPEN_BROWSER_LOCALE ? ['--env', 'OPEN_BROWSER_LOCALE=' + locale] : [];
  execFileSync('open', [...language, bundle], { stdio: 'inherit' });
} else {
  const service = fileURLToPath(new URL('../service.mjs', import.meta.url));
  process.env.OPEN_BROWSER_NATIVE_CDP ??= '1';
  process.env.OPEN_BROWSER_NATIVE_LIFECYCLE ??= '1';
  execFileSync(process.execPath, [service, '--chromium'], { stdio: 'inherit' });
}
