#!/usr/bin/env node
/**
 * Backport of an electron-builder fix (their issue 10296, fixed in 26.12.0) for the Windows installer.
 *
 * On a first install the installer reads 16 KB from a short system string. When the memory behind it
 * is not mapped, the installer crashes with 0xC0000005 before it installs anything. This copies only
 * the string. Only the NSIS template changes, so macOS and Linux packages are not affected.
 * Remove this script once electron-builder is 26.12.0 or newer.
 */
const fs = require('fs');
const path = require('path');

const UNSAFE = "System::Call '*$2(&w${NSIS_MAX_STRLEN} .s)'";
const SAFE = "System::Call 'KERNEL32::lstrcpyW(w .s, p r2)p'";

/** Returns the corrected template. Throws when it is neither the known faulty nor the corrected one. */
function fixTemplate(text) {
  if (text.includes(SAFE) && !text.includes(UNSAFE)) return text;
  if (text.split(UNSAFE).length !== 2) {
    throw new Error('The electron-builder installer template changed. Check whether this fix is still needed.');
  }
  return text.replace(UNSAFE, () => SAFE);
}

if (require.main === module) {
  const root = path.dirname(require.resolve('app-builder-lib/package.json'));
  const file = path.join(root, 'templates', 'nsis', 'multiUser.nsh');
  fs.writeFileSync(file, fixTemplate(fs.readFileSync(file, 'utf8')));
  console.log('ok: the installer template reads only the folder name on a first install');
}

module.exports = { fixTemplate };
