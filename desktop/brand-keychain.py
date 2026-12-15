#!/usr/bin/env python3
"""Apply the macOS Keychain service-name source patch to a staged Chromium app.

The matching upstream source edit is in patches/chromium-macos-keychain-service.patch.
Digests are from the official chromium-browser-snapshots/{Mac_Arm,Mac}/1770805
archives. The input and output digests cover the complete, pre-codesign framework.
"""
import argparse
import hashlib
import mmap
import os
from pathlib import Path
import plistlib
import stat
import struct
from tempfile import NamedTemporaryFile

VERSION = '161.0.8217.0'
REVISION = '9e1c716984a430f19d25b9f7ba02dc99d01f1a30'
FRAMEWORK = 'Chromium Framework'
SOURCE = b'Chromium Safe Storage'
DEV = os.environ.get('OPEN_BROWSER_BUILD_PROFILE', '').strip().lower() == 'dev'
STABLE_PRODUCT = b'open-browser Keychain'
PRODUCT = b'open-browser Dev Safe' if DEV else STABLE_PRODUCT
EXPECTED_BUNDLE = 'local.open-browser-dev.chromium' if DEV else 'local.open-browser.chromium'
# Mach CPU type -> offset in __TEXT,__const, input hash, branded hash.
RELEASE = {
    0x0100000C: (260038460, '29aa646f0677f8df8af7472437973e9c7e991886416a1d11536f45997fd2f168',
                 '54c8d2780195a49045658c90780b16d9d9e51d4f62731902d9a57ec271e1f5b5'),
    0x01000007: (304090624, '431bd05f134f42ed27acee0020cfaa6bbecf493784a606c9cc0fe0b82090fe84',
                 'a024d08ed75419f8ebffce760f209945107e0795e18ef5cb8613b61ccffe172b'),
}


def in_readonly_constants(data, offset):
    command = 32  # mach_header_64
    for _ in range(struct.unpack_from('<I', data, 16)[0]):
        kind, length = struct.unpack_from('<II', data, command)
        if kind == 0x19:  # LC_SEGMENT_64
            protections, count = struct.unpack_from('<II', data, command + 60)
            for n in range(count):
                section = command + 72 + 80 * n
                name, segment, _, size, start = struct.unpack_from('<16s16sQQI', data, section)
                flags, = struct.unpack_from('<I', data, section + 64)
                if (name.rstrip(b'\0') == b'__const' and segment.rstrip(b'\0') == b'__TEXT'
                        and not protections & 2 and not flags & 0x80000400
                        and start <= offset and offset + len(SOURCE) < start + size):
                    return True
        command += length
    return False


def matches_branded_digest(data, offset, stable_digest):
    # Dev differs from the pinned Stable output at exactly this constant.
    end = offset + len(PRODUCT)
    if data[offset:end] != PRODUCT:
        return False
    view = memoryview(data)
    digest = hashlib.sha256(view[:offset])
    digest.update(STABLE_PRODUCT)
    digest.update(view[end:])
    return digest.hexdigest() == stable_digest


def brand(bundle):
    bundle = bundle.resolve(strict=True)
    with (bundle / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    expected_name = 'open-browser-dev.app' if DEV else 'open-browser.app'
    if (bundle.name != expected_name or info.get('CFBundleIdentifier') != EXPECTED_BUNDLE
            or info.get('CFBundleShortVersionString') != VERSION
            or info.get('SCMRevision', '').split('-')[0] != REVISION):
        raise ValueError('Expected the staged open-browser Chromium bundle at the pinned upstream revision')
    binary = bundle / 'Contents/Frameworks' / (FRAMEWORK + '.framework') / 'Versions' / VERSION / FRAMEWORK
    if binary.resolve(strict=True) != binary:
        raise ValueError('Expected a regular framework binary inside the staged bundle')
    with binary.open('rb') as source, mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_COPY) as data:
        magic, cpu = struct.unpack_from('<II', data)
        if magic != 0xFEEDFACF or cpu not in RELEASE:
            raise ValueError('Unrecognized framework architecture')
        offset, before, after = RELEASE[cpu]
        digest = hashlib.sha256(data).hexdigest()
        if matches_branded_digest(data, offset, after):
            return
        if digest != before:
            raise ValueError('Framework SHA-256 differs from the reviewed official release')
        if (len(SOURCE) != len(PRODUCT) or not in_readonly_constants(data, offset)
                or data[offset-1:offset+len(SOURCE)+10] != b'\0' + SOURCE + b'\0Chromium\0'
                or data.find(SOURCE) != offset or data.find(SOURCE, offset + 1) != -1):
            raise ValueError('Unexpected keychain service constant layout')
        data[offset:offset+len(SOURCE)] = PRODUCT
        if not matches_branded_digest(data, offset, after):
            raise ValueError('Unexpected branded framework digest')
        # Publish a fully verified copy atomically, even for hardlinked input.
        with NamedTemporaryFile(dir=binary.parent, prefix='.open-browser-keychain-', delete=False) as temp:
            staged = Path(temp.name)
            try:
                temp.write(data)
                temp.flush()
                os.fchmod(temp.fileno(), stat.S_IMODE(os.fstat(source.fileno()).st_mode))
                os.fsync(temp.fileno())
                os.replace(staged, binary)
            finally:
                if staged.exists():
                    staged.unlink()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    brand(parser.parse_args().bundle)
