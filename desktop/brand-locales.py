#!/usr/bin/env python3
"""Brand the Chromium 161 UI resources in a staged app before signing."""
import argparse
import json
from pathlib import Path
import re
import struct


HEADER = struct.Struct('<IB3xHH')
ENTRY = struct.Struct('<HI')
ALIAS = struct.Struct('<HH')
# Reviewed against the pinned engine's English locale. 951 and 953 are
# aliased window-title templates. Engine notices and credits have other IDs.
DISPLAY = {
    103: 'Chromium',
    302: 'About &Chromium',
    801: 'About Chromium',
    802: 'Get help with Chromium',
    893: 'Go to About Chromium page',
    918: 'Chromium',
    951: '$1 - Chromium',
    953: '$1 - Chromium',
    1127: 'Customize Chromium',
}
VERSION_TEMPLATE = 'Version $1$2  ($3) $4 $5'
VERSION_PREFIX = re.compile(r'^open-browser [0-9.]+ · Chromium ')
PRODUCT = re.compile('Chromium|क्रोमियम|Çĥrömîûm', re.IGNORECASE)


def resources(data):
    version, encoding, count, aliases = HEADER.unpack_from(data)
    if (version, encoding) != (5, 1):
        raise ValueError('Expected a Chromium v5 UTF-8 locale pack')
    start = HEADER.size
    entries = list(ENTRY.iter_unpack(data[start:start + (count + 1) * ENTRY.size]))
    index = start + (count + 1) * ENTRY.size
    if entries[-1] != (0, len(data)) or entries[0][1] != index + aliases * ALIAS.size:
        raise ValueError('Unexpected Chromium resource offsets')
    result = {key: data[offset:entries[i + 1][1]]
              for i, (key, offset) in enumerate(entries[:-1])}
    for key, target in ALIAS.iter_unpack(data[index:entries[0][1]]):
        result[key] = result[entries[target][0]]
    return result


def pack(values):
    entries, aliases, indices = [], [], {}
    for key, value in sorted(values.items()):
        if value in indices:
            aliases.append(ALIAS.pack(key, indices[value]))
        else:
            indices[value] = len(entries)
            entries.append((key, value))
    offset = HEADER.size + (len(entries) + 1) * ENTRY.size + len(aliases) * ALIAS.size
    table = []
    for key, value in entries:
        table.append(ENTRY.pack(key, offset))
        offset += len(value)
    return b''.join([HEADER.pack(5, 1, len(entries), len(aliases)), *table,
                     ENTRY.pack(0, offset), *aliases, *(value for _, value in entries)])


def brand(app):
    version = json.loads((Path(__file__).resolve().parents[1] / 'package.json').read_text())['version']
    prefix = f'open-browser {version} · Chromium '
    portable = app / 'locales' / 'en-US.pak'
    locations = [portable] if portable.exists() else sorted(app.glob(
        'Contents/Frameworks/*.framework/Versions/[0-9]*/Resources/en.lproj/locale.pak'))
    if not locations:
        raise ValueError(f'Missing Chromium English resources under {app}')
    changed = 0
    for english in locations:
        en = resources(english.read_bytes())
        # Resource numbers differ by platform. Match the About template, then
        # keep the translated engine version, build type and architecture intact.
        version_keys = [k for k, value in en.items()
                        if VERSION_PREFIX.sub('', value.decode(errors='replace')) == VERSION_TEMPLATE]
        if len(version_keys) != 1:
            raise ValueError('Review Chromium About version template')
        version_key = version_keys[0]
        if english == portable:
            display = {key: DISPLAY[key] for key in (801, 893)}
            paths = english.parent.glob('*.pak')
        else:
            display = DISPLAY
            paths = english.parent.parent.glob('*.lproj/locale.pak')
        for key, expected in display.items():
            if en.get(key, b'').decode() not in (expected, PRODUCT.sub('open-browser', expected)):
                raise ValueError(f'Chromium English resource {key} changed; review this engine version')
        for path in sorted(paths):
            values = resources(path.read_bytes())
            modified = False
            if version_key in values:
                original = values[version_key].decode()
                updated = prefix + VERSION_PREFIX.sub('', original)
                if updated != original:
                    values[version_key] = updated.encode()
                    modified = True
            for key in display.keys() & values.keys():
                original = values[key].decode()
                replacement = PRODUCT.sub('open-browser', original)
                if 'open-browser' not in replacement:
                    raise ValueError(f'Unrecognized product spelling in {path.parent.name} resource {key}')
                if replacement != original:
                    values[key] = replacement.encode()
                    modified = True
            if modified:
                path.write_bytes(pack(values))
                changed += 1
    return changed


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path, help='Staged Chromium .app or portable engine directory')
    print(f'Branded {brand(parser.parse_args().app)} Chromium locale packs')
