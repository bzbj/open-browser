// Chromium upstream snapshots. A single version can have many revisions.
// Pin both the revision and archive contents for every supported target.
// Source: https://chromium.googlesource.com/chromium/src/+/9e1c716984a430f19d25b9f7ba02dc99d01f1a30
export const chromiumVersion = '161.0.8217.0';
export const chromiumRevision = '1770805';

const builds = {
  'darwin-arm64': ['Mac_Arm', 'chrome-mac', 'Chromium.app/Contents/MacOS/Chromium',
    '4219311cb27fb9393f74b1f403434c3663098daacce0e4f6a4c415e34be2100f'],
  'darwin-x64': ['Mac', 'chrome-mac', 'Chromium.app/Contents/MacOS/Chromium',
    '471cacc3c49afd11cabe3911413ef548d6f4377ef034f3853f1b971e3a9a07bd'],
  'linux-x64': ['Linux_x64', 'chrome-linux', 'chrome',
    '049852508582b3a97a7758c3bec064dac7964873ef079f705323556084eb09e3'],
  'win32-x64': ['Win_x64', 'chrome-win', 'chrome.exe',
    'aaab67dd184d28ddce3c1a8dcb25989478d05cc5817069cdada399a3b111e781'],
};

export function chromiumBuild(platform = process.platform, arch = process.arch) {
  const target = platform + '-' + arch;
  if (!builds[target]) throw new Error('Unsupported Chromium target: ' + target);
  const [bucket, root, executable, sha256] = builds[target];
  const id = chromiumVersion + '-r' + chromiumRevision + '-' + target;
  return {
    root, executable, sha256,
    archive: 'chromium-' + id + '.zip',
    directory: 'chromium-' + id,
    manifest: 'engine-' + id + '.json',
    url: `https://storage.googleapis.com/chromium-browser-snapshots/${bucket}/${chromiumRevision}/${root}.zip`,
  };
}
