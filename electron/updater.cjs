'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_OWNER = 'engbatuhanarslan';
const REPO_NAME = 'mac-vector';
const RELEASES_PAGE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_METADATA_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024; // 1 GiB

const ALLOWED_HOST_RULES = Object.freeze({
  'github.com': (pathname) =>
    pathname === `/${REPO_OWNER}/${REPO_NAME}/releases` ||
    pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}/`),
  'api.github.com': (pathname) =>
    pathname.startsWith(`/repos/${REPO_OWNER}/${REPO_NAME}/`),
  'objects.githubusercontent.com': (pathname) => pathname.startsWith('/'),
  'release-assets.githubusercontent.com': (pathname) => pathname.startsWith('/'),
});

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * Normalize macOS CPU architecture to 'arm64' or 'x64'.
 * Returns null for any unsupported or unknown architecture.
 */
function normalizeArch(arch) {
  if (typeof arch !== 'string') return null;
  const normalized = arch.trim().toLowerCase();
  if (normalized === 'arm64' || normalized === 'aarch64') return 'arm64';
  if (normalized === 'x64' || normalized === 'x86_64' || normalized === 'amd64') return 'x64';
  return null;
}

/**
 * Strictly match a candidate update architecture against the running architecture.
 */
function isArchCompatible(candidateArch, runtimeArch = process.arch) {
  const c = normalizeArch(candidateArch);
  const r = normalizeArch(runtimeArch);
  return c !== null && r !== null && c === r;
}

/**
 * Parse a strict SemVer 2.0.0 string (optional leading 'v').
 * Returns null if malformed.
 */
function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prerelease = match[4]
    ? match[4].split('.').map((part) => {
        if (/^\d+$/.test(part)) {
          if (part.length > 1 && part.startsWith('0')) return null;
          return Number(part);
        }
        return part;
      })
    : [];

  if (prerelease.some((item) => item === null)) return null;

  return {
    raw: trimmed,
    version: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ''}`,
    major,
    minor,
    patch,
    prerelease,
  };
}

/**
 * Compare two parsed SemVer objects. Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
function compareParsedSemver(a, b) {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai > bi ? 1 : -1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai > bi ? 1 : -1;
  }
  return 0;
}

/**
 * Strict semantic version comparison: returns true ONLY when candidate > current.
 * Rejects downgrades, equal versions, and malformed version strings.
 */
function isNewerSemver(candidate, current) {
  const parsedCandidate = parseSemver(candidate);
  const parsedCurrent = parseSemver(current);
  if (!parsedCandidate || !parsedCurrent) return false;
  return compareParsedSemver(parsedCandidate, parsedCurrent) > 0;
}

/**
 * Validate an update metadata or download URL against the strict HTTPS allowlist.
 * Rejects non-HTTPS schemes, credentials, custom ports, path traversal, and non-allowlisted hosts.
 */
function validateUpdateUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, reason: 'Update URL must be a non-empty string' };
  }
  if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) {
    return { ok: false, reason: 'Update URL contains forbidden control or backslash characters' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Update URL is malformed' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Update URL must use HTTPS (got ${parsed.protocol})` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Update URL must not contain embedded credentials' };
  }
  if (parsed.port !== '') {
    return { ok: false, reason: 'Update URL must use default HTTPS port 443' };
  }

  const rawPathPart = rawUrl.slice(parsed.origin.length).split(/[?#]/, 1)[0];
  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, reason: 'Update URL contains invalid percent-encoding' };
  }

  const traversalPattern = /(^|\/)\.\.(\/|$)|%2e%2e|%2f|%5c|\\/i;
  if (
    traversalPattern.test(rawPathPart) ||
    traversalPattern.test(parsed.pathname) ||
    traversalPattern.test(decodedPath)
  ) {
    return { ok: false, reason: 'Update URL contains path traversal sequence' };
  }

  const host = parsed.hostname.toLowerCase();
  const pathValidator = ALLOWED_HOST_RULES[host];
  if (!pathValidator) {
    return { ok: false, reason: `Host '${host}' is not in the MacVector update allowlist` };
  }
  if (!pathValidator(parsed.pathname)) {
    return { ok: false, reason: `Path '${parsed.pathname}' is not allowed on host '${host}'` };
  }

  return { ok: true, url: parsed.toString() };
}

function assertAllowedUpdateUrl(rawUrl) {
  const result = validateUpdateUrl(rawUrl);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.url;
}

/**
 * Resolve the enclosing .app bundle path from an executable path (e.g. .../MacVector.app/Contents/MacOS/MacVector).
 */
function resolveAppBundlePath(execPath) {
  if (typeof execPath !== 'string' || !execPath.trim()) return null;
  // Bundle paths are macOS paths, also when the tests run on Windows.
  let current = path.posix.resolve(execPath);
  while (true) {
    if (current.endsWith('.app')) return current;
    const parent = path.posix.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Detect whether the running macOS application is a packaged, Developer-ID-signed bundle.
 * Fail-closed: returns signed=false on any error, dev build, ad-hoc signature, or non-macOS host.
 */
function detectMacSigningStatus({
  platform = process.platform,
  isPackaged = false,
  execPath = process.execPath,
  appBundlePath = null,
  runCommand = execFileSync,
} = {}) {
  if (platform !== 'darwin') {
    return {
      signed: false,
      status: 'unsupported_platform',
      authority: null,
      teamId: null,
      bundlePath: null,
      reason: 'Signed macOS auto-updates are only supported on macOS.',
    };
  }

  if (!isPackaged) {
    return {
      signed: false,
      status: 'dev_build',
      authority: null,
      teamId: null,
      bundlePath: null,
      reason: 'Running unpackaged development build; automatic updates are disabled.',
    };
  }

  const bundlePath = appBundlePath || resolveAppBundlePath(execPath);
  if (!bundlePath) {
    return {
      signed: false,
      status: 'unsigned_build',
      authority: null,
      teamId: null,
      bundlePath: null,
      reason: 'Could not locate enclosing .app bundle for signature verification.',
    };
  }

  try {
    runCommand('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundlePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
  } catch (error) {
    return {
      signed: false,
      status: 'unsigned_build',
      authority: null,
      teamId: null,
      bundlePath,
      reason: `macOS code signature verification failed: ${error.message || 'codesign verify failed'}`,
    };
  }

  let detailsOutput = '';
  try {
    const out = runCommand('/usr/bin/codesign', ['-dv', '--verbose=4', bundlePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    detailsOutput = typeof out === 'string' ? out : String(out || '');
  } catch (error) {
    // codesign -dv prints to stderr and may succeed or attach stderr to error
    const combined = `${error.stdout || ''}\n${error.stderr || ''}`.trim();
    if (!combined) {
      return {
        signed: false,
        status: 'unsigned_build',
        authority: null,
        teamId: null,
        bundlePath,
        reason: `Unable to inspect code signing authority: ${error.message || 'codesign -dv failed'}`,
      };
    }
    detailsOutput = combined;
  }

  // Note: when runCommand is real execFileSync, codesign -dv exits 0 and writes to stderr,
  // so execFileSync returns stdout (often empty) unless stderr is captured. Handle that via
  // a helper fallback using sh-free spawnSync when default execFileSync returns empty stdout.
  if (!detailsOutput.trim() && runCommand === execFileSync) {
    const { spawnSync } = require('node:child_process');
    const res = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', bundlePath], {
      encoding: 'utf8',
      timeout: 10000,
    });
    detailsOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
  }

  if (/Signature=adhoc/i.test(detailsOutput)) {
    return {
      signed: false,
      status: 'unsigned_build',
      authority: null,
      teamId: null,
      bundlePath,
      reason: 'App bundle uses an ad-hoc signature; Developer ID Application signing is required for auto-updates.',
    };
  }

  const authorityMatch = detailsOutput.match(/^Authority=(Developer ID Application:.+)$/m);
  if (!authorityMatch) {
    return {
      signed: false,
      status: 'unsigned_build',
      authority: null,
      teamId: null,
      bundlePath,
      reason: 'App bundle is not signed with a Developer ID Application certificate.',
    };
  }

  const teamMatch = detailsOutput.match(/^TeamIdentifier=([A-Z0-9]+)$/m);
  return {
    signed: true,
    status: 'signed_developer_id',
    authority: authorityMatch[1].trim(),
    teamId: teamMatch ? teamMatch[1].trim() : null,
    bundlePath,
    reason: 'Verified Developer ID Application signature.',
  };
}

/**
 * Decode a SHA-512 digest given as base64 (88 chars -> 64 bytes) or hex (128 chars -> 64 bytes).
 * Returns a 64-byte Buffer or null if malformed.
 */
function decodeSha512Digest(expected) {
  if (typeof expected !== 'string') return null;
  const trimmed = expected.trim();
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (/^[A-Za-z0-9+/]{86}==$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === 64) return buf;
  }
  return null;
}

/**
 * Compute the SHA-512 digest of a file on disk.
 */
function computeFileSha512(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      const digest = hash.digest();
      resolve({
        buffer: digest,
        base64: digest.toString('base64'),
        hex: digest.toString('hex'),
      });
    });
  });
}

/**
 * Verify a downloaded file against an expected SHA-512 digest (base64 or hex) using constant-time comparison.
 */
async function verifyFileSha512(filePath, expectedSha512) {
  const expectedBuf = decodeSha512Digest(expectedSha512);
  if (!expectedBuf) {
    return {
      ok: false,
      reason: 'Expected SHA-512 digest is missing or malformed',
      actualBase64: null,
      actualHex: null,
    };
  }

  const actual = await computeFileSha512(filePath);
  const matches =
    actual.buffer.length === expectedBuf.length &&
    crypto.timingSafeEqual(actual.buffer, expectedBuf);

  return {
    ok: matches,
    reason: matches ? null : 'SHA-512 checksum mismatch; update archive may be corrupted or tampered',
    actualBase64: actual.base64,
    actualHex: actual.hex,
  };
}

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse a MacVector / electron-updater style latest-mac*.yml manifest deterministically.
 */
function parseUpdateManifestYaml(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    throw new Error('Update manifest is empty');
  }

  const manifest = {
    version: null,
    arch: null,
    path: null,
    url: null,
    sha512: null,
    size: null,
    releaseDate: null,
    files: [],
  };

  let inFiles = false;
  let currentFile = null;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed === 'files:') {
      inFiles = true;
      currentFile = null;
      continue;
    }

    if (inFiles && /^\s+-\s+/.test(rawLine)) {
      currentFile = {};
      manifest.files.push(currentFile);
      const rest = rawLine.replace(/^\s+-\s+/, '');
      const kv = rest.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/);
      if (kv) {
        const [, key, val] = kv;
        currentFile[key] = key === 'size' ? Number(unquoteYamlScalar(val)) : unquoteYamlScalar(val);
      }
      continue;
    }

    if (inFiles && /^\s{4,}[A-Za-z0-9_]+\s*:/.test(rawLine) && currentFile) {
      const kv = trimmed.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/);
      if (kv) {
        const [, key, val] = kv;
        currentFile[key] = key === 'size' ? Number(unquoteYamlScalar(val)) : unquoteYamlScalar(val);
      }
      continue;
    }

    inFiles = false;
    currentFile = null;
    const kv = trimmed.match(/^([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (!kv) continue;
    const [, key, val] = kv;
    const parsedVal = unquoteYamlScalar(val);
    if (key === 'size') {
      manifest.size = Number(parsedVal);
    } else if (Object.prototype.hasOwnProperty.call(manifest, key)) {
      manifest[key] = parsedVal;
    }
  }

  if (!parseSemver(manifest.version)) {
    throw new Error(`Update manifest contains invalid version: '${manifest.version}'`);
  }

  const primaryFile = manifest.files[0] || null;
  const resolvedUrl = manifest.url || manifest.path || (primaryFile && primaryFile.url) || null;
  const resolvedSha512 = manifest.sha512 || (primaryFile && primaryFile.sha512) || null;
  const resolvedSize =
    Number.isFinite(manifest.size) && manifest.size > 0
      ? manifest.size
      : primaryFile && Number.isFinite(primaryFile.size) && primaryFile.size > 0
        ? primaryFile.size
        : null;
  const resolvedArch = normalizeArch(
    manifest.arch ||
      (primaryFile && primaryFile.arch) ||
      inferArchFromFilename(resolvedUrl)
  );

  if (!resolvedUrl) {
    throw new Error('Update manifest is missing download URL or path');
  }
  if (!decodeSha512Digest(resolvedSha512)) {
    throw new Error('Update manifest is missing a valid SHA-512 digest');
  }
  if (!resolvedArch) {
    throw new Error('Update manifest is missing a valid target architecture (arm64 or x64)');
  }

  return {
    version: parseSemver(manifest.version).version,
    arch: resolvedArch,
    url: resolvedUrl,
    sha512: resolvedSha512.trim(),
    size: resolvedSize,
    releaseDate: manifest.releaseDate || null,
    files: manifest.files,
  };
}

function inferArchFromFilename(name) {
  if (typeof name !== 'string') return null;
  const lower = name.toLowerCase();
  if (/(^|[-_.])arm64([-_.]|$)/.test(lower)) return 'arm64';
  if (/(^|[-_.])(x64|x86_64)([-_.]|$)/.test(lower)) return 'x64';
  return null;
}

/**
 * Perform an allowlist-enforced HTTPS GET with strict redirect validation.
 */
function fetchAllowlistedBuffer(rawUrl, {
  headers = {},
  maxBytes = MAX_METADATA_BYTES,
  timeoutMs = REQUEST_TIMEOUT_MS,
  httpsModule = https,
  redirectCount = 0,
} = {}) {
  const safeUrl = assertAllowedUpdateUrl(rawUrl);

  return new Promise((resolve, reject) => {
    const req = httpsModule.get(
      safeUrl,
      {
        headers: {
          'User-Agent': 'MacVector-Updater',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.resume();
          const location = res.headers && res.headers.location;
          if (!location) {
            reject(new Error(`Redirect (${status}) missing Location header`));
            return;
          }
          if (redirectCount >= MAX_REDIRECTS) {
            reject(new Error(`Too many redirects (max ${MAX_REDIRECTS})`));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, safeUrl).toString();
          } catch {
            reject(new Error('Invalid redirect URL'));
            return;
          }
          const check = validateUpdateUrl(nextUrl);
          if (!check.ok) {
            reject(new Error(`Blocked redirect to disallowed URL: ${check.reason}`));
            return;
          }
          fetchAllowlistedBuffer(check.url, {
            headers,
            maxBytes,
            timeoutMs,
            httpsModule,
            redirectCount: redirectCount + 1,
          }).then(resolve, reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Update server returned HTTP ${status}`));
          return;
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            reject(new Error(`Response exceeded maximum allowed size (${maxBytes} bytes)`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Update request timed out'));
    });
    req.on('error', reject);
  });
}

/**
 * Download an update archive from an allowlisted HTTPS URL directly to disk with redirect checks.
 */
function downloadAllowlistedFile(rawUrl, destinationPath, {
  expectedSize = null,
  onProgress = null,
  timeoutMs = 60000,
  httpsModule = https,
  redirectCount = 0,
} = {}) {
  const safeUrl = assertAllowedUpdateUrl(rawUrl);

  return new Promise((resolve, reject) => {
    const req = httpsModule.get(
      safeUrl,
      {
        headers: { 'User-Agent': 'MacVector-Updater' },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.resume();
          const location = res.headers && res.headers.location;
          if (!location) {
            reject(new Error(`Redirect (${status}) missing Location header`));
            return;
          }
          if (redirectCount >= MAX_REDIRECTS) {
            reject(new Error(`Too many redirects (max ${MAX_REDIRECTS})`));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, safeUrl).toString();
          } catch {
            reject(new Error('Invalid redirect URL'));
            return;
          }
          const check = validateUpdateUrl(nextUrl);
          if (!check.ok) {
            reject(new Error(`Blocked redirect to disallowed URL: ${check.reason}`));
            return;
          }
          downloadAllowlistedFile(check.url, destinationPath, {
            expectedSize,
            onProgress,
            timeoutMs,
            httpsModule,
            redirectCount: redirectCount + 1,
          }).then(resolve, reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Update download failed with HTTP ${status}`));
          return;
        }

        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        const out = fs.createWriteStream(destinationPath, { mode: 0o600 });
        const totalExpected = expectedSize || Number(res.headers['content-length']) || null;
        let received = 0;

        const abortDownload = (err) => {
          out.destroy();
          try {
            if (fs.existsSync(destinationPath)) fs.unlinkSync(destinationPath);
          } catch {
            // ignore cleanup errors
          }
          reject(err);
        };

        res.on('data', (chunk) => {
          received += chunk.length;
          if (received > MAX_ARCHIVE_BYTES) {
            req.destroy();
            abortDownload(new Error('Downloaded archive exceeded maximum allowed size'));
            return;
          }
          if (onProgress && totalExpected && totalExpected > 0) {
            onProgress(Math.min(100, Math.round((received / totalExpected) * 100)));
          }
        });

        res.on('error', abortDownload);
        out.on('error', abortDownload);
        out.on('finish', () => {
          out.close(() => resolve({ filePath: destinationPath, bytes: received }));
        });
        res.pipe(out);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Update download timed out'));
    });
    req.on('error', reject);
  });
}

function summarizeReleaseNotes(body, maxLen = 400) {
  if (typeof body !== 'string' || !body.trim()) return null;
  const cleaned = body.replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Create a fail-closed macOS update controller.
 */
function createUpdater({
  currentVersion = '1.0.0',
  arch = process.arch,
  platform = process.platform,
  isPackaged = false,
  execPath = process.execPath,
  appBundlePath = null,
  stagingDir = path.join(os.tmpdir(), 'macvector-updates'),
  detectSigning = detectMacSigningStatus,
  fetchBuffer = fetchAllowlistedBuffer,
  downloadFile = downloadAllowlistedFile,
  applyUpdate = null,
  onStateChange = null,
} = {}) {
  const runtimeArch = normalizeArch(arch) || String(arch);
  const initialSigning = detectSigning({ platform, isPackaged, execPath, appBundlePath });

  let state = {
    status: initialSigning.signed ? 'idle' : 'unsigned_build',
    currentVersion,
    arch: runtimeArch,
    signing: initialSigning,
    autoInstallAllowed: Boolean(initialSigning.signed),
    updateAvailable: false,
    availableVersion: null,
    releaseDate: null,
    releaseNotes: null,
    releaseUrl: RELEASES_PAGE_URL,
    downloadUrl: null,
    expectedSha512: null,
    expectedSize: null,
    stagedPath: null,
    progress: null,
    checkedAt: null,
    error: null,
  };

  function setState(patch) {
    state = { ...state, ...patch };
    if (typeof onStateChange === 'function') {
      onStateChange({ ...state, signing: { ...state.signing } });
    }
    return getState();
  }

  function getState() {
    return { ...state, signing: { ...state.signing } };
  }

  async function checkForUpdates() {
    const signing = detectSigning({ platform, isPackaged, execPath, appBundlePath });
    const autoInstallAllowed = Boolean(signing.signed);

    setState({
      status: 'checking',
      signing,
      autoInstallAllowed,
      error: null,
      progress: null,
    });

    try {
      const releaseBuf = await fetchBuffer(LATEST_RELEASE_API_URL, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      const release = JSON.parse(releaseBuf.toString('utf8'));
      const releaseUrlCheck = validateUpdateUrl(release.html_url || RELEASES_PAGE_URL);
      const safeReleaseUrl = releaseUrlCheck.ok ? releaseUrlCheck.url : RELEASES_PAGE_URL;
      const releaseNotes = summarizeReleaseNotes(release.body);
      const assets = Array.isArray(release.assets) ? release.assets : [];

      const archManifestName = `latest-mac-${runtimeArch}.yml`;
      const manifestAsset =
        assets.find((a) => a && a.name === archManifestName) ||
        assets.find((a) => a && a.name === 'latest-mac.yml');

      let candidateVersion = release.tag_name || release.name || null;
      let candidateArch = runtimeArch;
      let downloadUrl = null;
      let expectedSha512 = null;
      let expectedSize = null;
      let releaseDate = release.published_at || null;

      if (manifestAsset && manifestAsset.browser_download_url) {
        const safeManifestUrl = assertAllowedUpdateUrl(manifestAsset.browser_download_url);
        const manifestBuf = await fetchBuffer(safeManifestUrl, {
          headers: { Accept: 'application/octet-stream' },
        });
        const manifest = parseUpdateManifestYaml(manifestBuf.toString('utf8'));

        if (!isArchCompatible(manifest.arch, runtimeArch)) {
          throw new Error(
            `Update manifest architecture '${manifest.arch}' does not match running architecture '${runtimeArch}'`
          );
        }

        candidateVersion = manifest.version;
        candidateArch = manifest.arch;
        expectedSha512 = manifest.sha512;
        expectedSize = manifest.size;
        releaseDate = manifest.releaseDate || releaseDate;

        if (/^https?:\/\//i.test(manifest.url)) {
          downloadUrl = assertAllowedUpdateUrl(manifest.url);
        } else {
          const matchingAsset = assets.find((a) => a && a.name === path.basename(manifest.url));
          if (matchingAsset && matchingAsset.browser_download_url) {
            downloadUrl = assertAllowedUpdateUrl(matchingAsset.browser_download_url);
          } else {
            throw new Error(`Release asset '${manifest.url}' referenced by manifest was not found`);
          }
        }
      } else if (autoInstallAllowed) {
        // Signed builds must have a checksum manifest to allow automatic download/install.
        throw new Error(`Release is missing required checksum manifest (${archManifestName})`);
      }

      const newer = isNewerSemver(candidateVersion, currentVersion);
      const parsedCandidate = parseSemver(candidateVersion);
      const normalizedAvailable = newer && parsedCandidate ? parsedCandidate.version : null;

      if (!autoInstallAllowed) {
        return setState({
          status: 'unsigned_build',
          updateAvailable: newer,
          availableVersion: normalizedAvailable,
          releaseDate,
          releaseNotes,
          releaseUrl: safeReleaseUrl,
          downloadUrl: null,
          expectedSha512: null,
          expectedSize: null,
          stagedPath: null,
          checkedAt: new Date().toISOString(),
          error: null,
        });
      }

      if (!newer) {
        return setState({
          status: 'up_to_date',
          updateAvailable: false,
          availableVersion: null,
          releaseDate,
          releaseNotes,
          releaseUrl: safeReleaseUrl,
          downloadUrl: null,
          expectedSha512: null,
          expectedSize: null,
          stagedPath: null,
          checkedAt: new Date().toISOString(),
          error: null,
        });
      }

      if (!isArchCompatible(candidateArch, runtimeArch)) {
        throw new Error(`Refusing cross-architecture update (${candidateArch} != ${runtimeArch})`);
      }

      return setState({
        status: 'update_available',
        updateAvailable: true,
        availableVersion: normalizedAvailable,
        releaseDate,
        releaseNotes,
        releaseUrl: safeReleaseUrl,
        downloadUrl,
        expectedSha512,
        expectedSize,
        stagedPath: null,
        checkedAt: new Date().toISOString(),
        error: null,
      });
    } catch (error) {
      return setState({
        status: 'error',
        error: error.message || 'Update check failed',
        checkedAt: new Date().toISOString(),
      });
    }
  }

  async function downloadUpdate({ confirmed = false } = {}) {
    if (!state.autoInstallAllowed || !state.signing.signed) {
      throw new Error('Automatic download is disabled on unsigned or development builds');
    }
    if (confirmed !== true) {
      throw new Error('Explicit user confirmation is required before downloading an update');
    }
    if (!state.updateAvailable || !state.availableVersion || !state.downloadUrl || !state.expectedSha512) {
      throw new Error('No verified update is available to download');
    }
    if (!isNewerSemver(state.availableVersion, currentVersion)) {
      throw new Error('Refusing to download non-upgrade version');
    }

    const safeDownloadUrl = assertAllowedUpdateUrl(state.downloadUrl);
    const archiveFilename = `MacVector-${state.availableVersion}-${runtimeArch}.zip`;
    const destinationPath = path.join(stagingDir, archiveFilename);

    setState({
      status: 'downloading',
      progress: 0,
      error: null,
      stagedPath: null,
    });

    try {
      await downloadFile(safeDownloadUrl, destinationPath, {
        expectedSize: state.expectedSize,
        onProgress: (progress) => setState({ progress }),
      });

      const verification = await verifyFileSha512(destinationPath, state.expectedSha512);
      if (!verification.ok) {
        try {
          if (fs.existsSync(destinationPath)) fs.unlinkSync(destinationPath);
        } catch {
          // ignore cleanup failure
        }
        throw new Error(verification.reason || 'SHA-512 verification failed');
      }

      return setState({
        status: 'ready_to_install',
        progress: 100,
        stagedPath: destinationPath,
        error: null,
      });
    } catch (error) {
      setState({
        status: 'error',
        progress: null,
        stagedPath: null,
        error: error.message || 'Update download failed',
      });
      throw error;
    }
  }

  async function installUpdate({ confirmed = false } = {}) {
    if (!state.autoInstallAllowed || !state.signing.signed) {
      throw new Error('Automatic installation is disabled on unsigned or development builds');
    }
    if (confirmed !== true) {
      throw new Error('Explicit user confirmation is required before restarting to install an update');
    }
    if (state.status !== 'ready_to_install' || !state.stagedPath || !state.expectedSha512) {
      throw new Error('No verified staged update is ready to install');
    }
    if (!fs.existsSync(state.stagedPath)) {
      throw new Error('Staged update archive is missing');
    }

    // Re-verify SHA-512 immediately before installation (fail-closed against TOCTOU tampering).
    const verification = await verifyFileSha512(state.stagedPath, state.expectedSha512);
    if (!verification.ok) {
      try {
        fs.unlinkSync(state.stagedPath);
      } catch {
        // ignore cleanup failure
      }
      setState({
        status: 'error',
        stagedPath: null,
        error: verification.reason || 'Staged update failed final SHA-512 verification',
      });
      throw new Error(verification.reason || 'Staged update failed final SHA-512 verification');
    }

    if (typeof applyUpdate === 'function') {
      await applyUpdate({
        stagedPath: state.stagedPath,
        version: state.availableVersion,
        arch: runtimeArch,
        bundlePath: state.signing.bundlePath,
      });
    }
    return getState();
  }

  return {
    getState,
    checkForUpdates,
    downloadUpdate,
    installUpdate,
  };
}

module.exports = {
  RELEASES_PAGE_URL,
  LATEST_RELEASE_API_URL,
  normalizeArch,
  isArchCompatible,
  parseSemver,
  isNewerSemver,
  validateUpdateUrl,
  assertAllowedUpdateUrl,
  resolveAppBundlePath,
  detectMacSigningStatus,
  decodeSha512Digest,
  computeFileSha512,
  verifyFileSha512,
  parseUpdateManifestYaml,
  fetchAllowlistedBuffer,
  downloadAllowlistedFile,
  createUpdater,
};
