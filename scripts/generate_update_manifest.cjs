#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeArch, parseSemver } = require('../electron/updater.cjs');

function computeSha512(filePath) {
  const hash = crypto.createHash('sha512');
  hash.update(fs.readFileSync(filePath));
  const digest = hash.digest();
  return {
    base64: digest.toString('base64'),
    hex: digest.toString('hex'),
  };
}

function formatManifestYaml({ version, arch, filename, sha512Base64, size, releaseDate }) {
  return [
    `version: ${version}`,
    `arch: ${arch}`,
    'files:',
    `  - url: ${filename}`,
    `    sha512: ${sha512Base64}`,
    `    size: ${size}`,
    `    arch: ${arch}`,
    `path: ${filename}`,
    `sha512: ${sha512Base64}`,
    `size: ${size}`,
    `releaseDate: '${releaseDate}'`,
    '',
  ].join('\n');
}

function generateUpdateManifest({
  version,
  arch,
  zipPath,
  dmgPath = null,
  outDir = null,
  releaseDate = new Date().toISOString(),
  writeDefault = false,
}) {
  const parsedVersion = parseSemver(version);
  if (!parsedVersion) {
    throw new Error(`Invalid semantic version: '${version}'`);
  }
  const normalizedArch = normalizeArch(arch);
  if (!normalizedArch) {
    throw new Error(`Unsupported macOS architecture: '${arch}' (expected arm64 or x64)`);
  }
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error(`Update zip archive not found: '${zipPath}'`);
  }

  const zipStat = fs.statSync(zipPath);
  if (!zipStat.isFile() || zipStat.size <= 0) {
    throw new Error(`Update zip archive is empty or not a regular file: '${zipPath}'`);
  }

  const zipDigest = computeSha512(zipPath);
  const zipFilename = path.basename(zipPath);
  const targetDir = outDir || path.dirname(zipPath);
  fs.mkdirSync(targetDir, { recursive: true });

  const yaml = formatManifestYaml({
    version: parsedVersion.version,
    arch: normalizedArch,
    filename: zipFilename,
    sha512Base64: zipDigest.base64,
    size: zipStat.size,
    releaseDate,
  });

  const archManifestPath = path.join(targetDir, `latest-mac-${normalizedArch}.yml`);
  fs.writeFileSync(archManifestPath, yaml, 'utf8');

  let defaultManifestPath = null;
  if (writeDefault) {
    defaultManifestPath = path.join(targetDir, 'latest-mac.yml');
    fs.writeFileSync(defaultManifestPath, yaml, 'utf8');
  }

  const checksumLines = [`${zipDigest.hex}  ${zipFilename}`];
  if (dmgPath && fs.existsSync(dmgPath)) {
    const dmgDigest = computeSha512(dmgPath);
    checksumLines.push(`${dmgDigest.hex}  ${path.basename(dmgPath)}`);
  }
  const checksumPath = path.join(targetDir, `SHA512SUMS-${normalizedArch}.txt`);
  fs.writeFileSync(checksumPath, `${checksumLines.join('\n')}\n`, 'utf8');

  return {
    version: parsedVersion.version,
    arch: normalizedArch,
    filename: zipFilename,
    sha512: zipDigest.base64,
    sha512Hex: zipDigest.hex,
    size: zipStat.size,
    releaseDate,
    manifestPath: archManifestPath,
    defaultManifestPath,
    checksumPath,
    yaml,
  };
}

function parseCliArgs(argv) {
  const opts = { writeDefault: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') opts.version = argv[++i];
    else if (arg === '--arch') opts.arch = argv[++i];
    else if (arg === '--zip') opts.zipPath = argv[++i];
    else if (arg === '--dmg') opts.dmgPath = argv[++i];
    else if (arg === '--out-dir') opts.outDir = argv[++i];
    else if (arg === '--release-date') opts.releaseDate = argv[++i];
    else if (arg === '--write-default') opts.writeDefault = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (!opts.version) {
      opts.version = require('../package.json').version;
    }
    const result = generateUpdateManifest(opts);
    console.log(
      `Generated ${path.basename(result.manifestPath)} & ${path.basename(result.checksumPath)} ` +
      `(v${result.version}, ${result.arch}, ${result.size} bytes)`
    );
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  computeSha512,
  formatManifestYaml,
  generateUpdateManifest,
};
