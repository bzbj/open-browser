#!/bin/zsh
set -eu
cd "${0:A:h}/.."
export OPEN_BROWSER_BUILD_PROFILE=stable OPEN_BROWSER_STABLE_SOURCE=1
runtime=/Applications/open-browser.app/Contents/Resources/node/bin/node
if [[ ! -x "$runtime" ]]; then
  runtime=/usr/local/bin/node
fi
exec "$runtime" manual-browser.mjs --gmail
