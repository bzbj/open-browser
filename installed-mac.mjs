import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromiumBuild } from './chromium-metadata.mjs';

// Source builds can use either a standalone app or an architecture-specific
// app inside the universal installer. The engine signature is checked on use.
export function findInstalledMacApp({arch = process.arch, home = homedir(), exists = existsSync} = {}) {
  const {manifest} = chromiumBuild('darwin', arch);
  const name = 'open-browser-' + arch + '.app';
  for (const dir of ['/Applications', path.join(home, 'Applications')]) {
    const outer = path.join(dir, 'open-browser.app');
    for (const app of [outer, path.join(outer, 'Contents/Resources', name), path.join(dir, name)]) {
      const code = path.join(app, 'Contents/Resources/app');
      const engine = path.join(code, '.open-browser/engine');
      const consoleDir = path.join(code, 'browser-extension/console');
      if (exists(path.join(engine, manifest)) && exists(path.join(consoleDir, 'manifest.json')))
        return {app, engine, consoleDir};
    }
  }
}
