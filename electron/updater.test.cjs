'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  RELEASES_PAGE_URL,
  LATEST_RELEASE_API_URL,
  normalizeArch,
  isArchCompatible,
  parseSemver,
  isNewerSemver,
  validateUpdateUrl,
  resolveAppBundlePath,
  detectMacSigningStatus,
  verifyFileSha512,
  parseUpdateManifestYaml,
  fetchAllowlistedBuffer,
  createUpdater,
} = require('./updater.cjs');

const { generateUpdateManifest } = require('../scripts/generate_update_manifest.cjs');

function makeSha512(buf) {
  const digest = crypto.createHash('sha512').update(buf).digest();
  return { base64: digest.toString('base64'), hex: digest.toString('hex') };
}

function makeMockHttps(responder) {
  return {
    get(url, _opts, cb) {
      const req = new EventEmitter();
      req.destroy = () => {};
      process.nextTick(() => {
        const spec = responder(url);
        const res = new EventEmitter();
        res.statusCode = spec.statusCode || 200;
        res.headers = spec.headers || {};
        res.resume = () => {};
        cb(res);
        if (spec.body !== undefined) {
          res.emit('data', Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body));
        }
        res.emit('end');
      });
      return req;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. SemVer comparison tests
// ---------------------------------------------------------------------------

test('isNewerSemver accepts strictly newer versions and rejects downgrades, equals, and malformed strings', () => {
  assert.equal(isNewerSemver('1.0.1', '1.0.0'), true);
  assert.equal(isNewerSemver('v1.2.0', '1.1.9'), true);
  assert.equal(isNewerSemver('2.0.0', '1.9.9'), true);
  assert.equal(isNewerSemver('1.0.0', '1.0.0-beta.1'), true);
  assert.equal(isNewerSemver('1.0.0-beta.2', '1.0.0-beta.1'), true);

  // Equal & downgrade rejected
  assert.equal(isNewerSemver('1.0.0', '1.0.0'), false);
  assert.equal(isNewerSemver('v1.0.0', '1.0.0'), false);
  assert.equal(isNewerSemver('0.9.9', '1.0.0'), false);
  assert.equal(isNewerSemver('1.0.0-rc.1', '1.0.0'), false);

  // Malformed rejected
  for (const bad of ['', '1.0', '1.0.0.0', 'v01.0.0', 'latest', '1.0.0;rm -rf /', null, undefined, 123]) {
    assert.equal(parseSemver(bad), null);
    assert.equal(isNewerSemver(bad, '1.0.0'), false);
    assert.equal(isNewerSemver('1.0.1', bad), false);
  }
});

// ---------------------------------------------------------------------------
// 2. URL allowlist & redirect tests
// ---------------------------------------------------------------------------

test('validateUpdateUrl allows only expected HTTPS GitHub release origins and blocks unsafe URLs', () => {
  const allowed = [
    RELEASES_PAGE_URL,
    LATEST_RELEASE_API_URL,
    'https://github.com/engbatuhanarslan/mac-vector/releases/download/v1.1.0/MacVector-1.1.0-arm64.zip',
    'https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345/asset.zip',
    'https://release-assets.githubusercontent.com/github-production-release-asset/12345/asset.zip',
  ];
  for (const url of allowed) {
    assert.equal(validateUpdateUrl(url).ok, true, `Expected allowed: ${url}`);
  }

  const disallowed = [
    'http://github.com/engbatuhanarslan/mac-vector/releases',
    'http://api.github.com/repos/engbatuhanarslan/mac-vector/releases/latest',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://evil.example.com/engbatuhanarslan/mac-vector/releases',
    'https://github.com/other-owner/mac-vector/releases',
    'https://api.github.com/repos/other-owner/mac-vector/releases/latest',
    'https://user:pass@github.com/engbatuhanarslan/mac-vector/releases',
    'https://github.com:8443/engbatuhanarslan/mac-vector/releases',
    'https://github.com/engbatuhanarslan/mac-vector/../../other/repo',
    'https://github.com/engbatuhanarslan/mac-vector/releases/%2e%2e/other',
    'https://github.com/engbatuhanarslan/mac-vector/releases\\evil',
    '',
  ];
  for (const url of disallowed) {
    assert.equal(validateUpdateUrl(url).ok, false, `Expected rejected: ${url}`);
  }
});

test('fetchAllowlistedBuffer follows allowlisted HTTPS redirects and blocks redirects to disallowed hosts', async () => {
  const allowedHttps = makeMockHttps((url) => {
    if (url.startsWith('https://github.com/')) {
      return {
        statusCode: 302,
        headers: {
          location: 'https://objects.githubusercontent.com/asset/latest-mac-arm64.yml',
        },
      };
    }
    return { statusCode: 200, body: 'ok-payload' };
  });

  const buf = await fetchAllowlistedBuffer(
    'https://github.com/engbatuhanarslan/mac-vector/releases/download/v1.1.0/latest-mac-arm64.yml',
    { httpsModule: allowedHttps }
  );
  assert.equal(buf.toString('utf8'), 'ok-payload');

  const evilRedirectHttps = makeMockHttps(() => ({
    statusCode: 302,
    headers: { location: 'https://attacker.example.net/payload.zip' },
  }));

  await assert.rejects(
    fetchAllowlistedBuffer(
      'https://github.com/engbatuhanarslan/mac-vector/releases/download/v1.1.0/MacVector-1.1.0-arm64.zip',
      { httpsModule: evilRedirectHttps }
    ),
    /Blocked redirect to disallowed URL/
  );
});

// ---------------------------------------------------------------------------
// 3. Architecture matching tests
// ---------------------------------------------------------------------------

test('architecture matching strictly enforces arm64 vs x64 compatibility', () => {
  assert.equal(normalizeArch('arm64'), 'arm64');
  assert.equal(normalizeArch('aarch64'), 'arm64');
  assert.equal(normalizeArch('x64'), 'x64');
  assert.equal(normalizeArch('x86_64'), 'x64');
  assert.equal(normalizeArch('ia32'), null);

  assert.equal(isArchCompatible('arm64', 'arm64'), true);
  assert.equal(isArchCompatible('x64', 'x64'), true);
  assert.equal(isArchCompatible('x64', 'arm64'), false);
  assert.equal(isArchCompatible('arm64', 'x64'), false);
});

// ---------------------------------------------------------------------------
// 4. Developer ID signing detection tests
// ---------------------------------------------------------------------------

test('detectMacSigningStatus fails closed on dev, unsigned, ad-hoc, and non-Developer-ID builds', () => {
  assert.equal(resolveAppBundlePath('/Applications/MacVector.app/Contents/MacOS/MacVector'), '/Applications/MacVector.app');

  const dev = detectMacSigningStatus({ platform: 'darwin', isPackaged: false });
  assert.equal(dev.signed, false);
  assert.equal(dev.status, 'dev_build');

  const nonMac = detectMacSigningStatus({ platform: 'linux', isPackaged: true });
  assert.equal(nonMac.signed, false);
  assert.equal(nonMac.status, 'unsupported_platform');

  const verifyFail = detectMacSigningStatus({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/MacVector.app/Contents/MacOS/MacVector',
    runCommand: () => {
      throw new Error('code object is not signed at all');
    },
  });
  assert.equal(verifyFail.signed, false);
  assert.equal(verifyFail.status, 'unsigned_build');

  const adHoc = detectMacSigningStatus({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/MacVector.app/Contents/MacOS/MacVector',
    runCommand: (_bin, args) => (args[0] === '--verify' ? '' : 'Signature=adhoc\n'),
  });
  assert.equal(adHoc.signed, false);
  assert.equal(adHoc.status, 'unsigned_build');

  const validSigned = detectMacSigningStatus({
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/MacVector.app/Contents/MacOS/MacVector',
    runCommand: (_bin, args) =>
      args[0] === '--verify'
        ? ''
        : 'Executable=/Applications/MacVector.app/Contents/MacOS/MacVector\nAuthority=Developer ID Application: MacVector Engineering (ABC1234567)\nTeamIdentifier=ABC1234567\n',
  });
  assert.equal(validSigned.signed, true);
  assert.equal(validSigned.status, 'signed_developer_id');
  assert.equal(validSigned.teamId, 'ABC1234567');
  assert.match(validSigned.authority, /^Developer ID Application:/);
});

// ---------------------------------------------------------------------------
// 5. SHA-512 verification & manifest generator tests
// ---------------------------------------------------------------------------

test('generateUpdateManifest emits deterministic YAML & SHA-512 that round-trips and catches tampering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macvector-manifest-test-'));
  try {
    const zipPath = path.join(dir, 'MacVector-1.2.0-arm64.zip');
    const dmgPath = path.join(dir, 'MacVector-1.2.0-arm64.dmg');
    const payload = Buffer.from('deterministic-zip-payload-arm64');
    const dmgPayload = Buffer.from('deterministic-dmg-payload-arm64');
    fs.writeFileSync(zipPath, payload);
    fs.writeFileSync(dmgPath, dmgPayload);

    const expectedZipHash = makeSha512(payload);
    const result = generateUpdateManifest({
      version: '1.2.0',
      arch: 'arm64',
      zipPath,
      dmgPath,
      outDir: dir,
      releaseDate: '2026-12-31T00:00:00.000Z',
    });

    assert.equal(result.sha512, expectedZipHash.base64);
    assert.equal(result.sha512Hex, expectedZipHash.hex);
    assert.ok(fs.existsSync(path.join(dir, 'latest-mac-arm64.yml')));
    assert.ok(fs.existsSync(path.join(dir, 'SHA512SUMS-arm64.txt')));

    const parsed = parseUpdateManifestYaml(fs.readFileSync(result.manifestPath, 'utf8'));
    assert.equal(parsed.version, '1.2.0');
    assert.equal(parsed.arch, 'arm64');
    assert.equal(parsed.url, 'MacVector-1.2.0-arm64.zip');
    assert.equal(parsed.sha512, expectedZipHash.base64);
    assert.equal(parsed.size, payload.length);

    // Verify matching base64 & hex digests
    assert.equal((await verifyFileSha512(zipPath, expectedZipHash.base64)).ok, true);
    assert.equal((await verifyFileSha512(zipPath, expectedZipHash.hex)).ok, true);

    // Tamper with payload and verify fail-closed
    fs.writeFileSync(zipPath, Buffer.from('tampered-zip-payload-arm64'));
    const tampered = await verifyFileSha512(zipPath, expectedZipHash.base64);
    assert.equal(tampered.ok, false);
    assert.match(tampered.reason, /SHA-512 checksum mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Updater controller end-to-end state machine & fail-closed guards
// ---------------------------------------------------------------------------

test('unsigned build exposes honest unsigned_build status, allows read-only check, and blocks auto-download/install', async () => {
  const releaseJson = {
    tag_name: 'v1.3.0',
    html_url: 'https://github.com/engbatuhanarslan/mac-vector/releases/tag/v1.3.0',
    body: 'Signed release notes summary.',
    published_at: '2026-12-31T00:00:00.000Z',
    assets: [],
  };

  const updater = createUpdater({
    currentVersion: '1.0.0',
    arch: 'arm64',
    platform: 'darwin',
    isPackaged: false,
    fetchBuffer: async (url) => {
      assert.equal(url, LATEST_RELEASE_API_URL);
      return Buffer.from(JSON.stringify(releaseJson));
    },
  });

  assert.equal(updater.getState().status, 'unsigned_build');
  assert.equal(updater.getState().autoInstallAllowed, false);

  const state = await updater.checkForUpdates();
  assert.equal(state.status, 'unsigned_build');
  assert.equal(state.autoInstallAllowed, false);
  assert.equal(state.updateAvailable, true);
  assert.equal(state.availableVersion, '1.3.0');
  assert.equal(state.releaseUrl, 'https://github.com/engbatuhanarslan/mac-vector/releases/tag/v1.3.0');
  assert.equal(state.downloadUrl, null);

  await assert.rejects(updater.downloadUpdate({ confirmed: true }), /unsigned or development builds/);
  await assert.rejects(updater.installUpdate({ confirmed: true }), /unsigned or development builds/);
});

test('signed build rejects arch mismatch, requires explicit confirmation, verifies SHA-512, and blocks tampered archives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macvector-updater-test-'));
  try {
    const validPayload = Buffer.from('signed-macvector-1.4.0-arm64-archive');
    const validHash = makeSha512(validPayload);
    const manifestUrl = 'https://github.com/engbatuhanarslan/mac-vector/releases/download/v1.4.0/latest-mac-arm64.yml';
    const zipUrl = 'https://github.com/engbatuhanarslan/mac-vector/releases/download/v1.4.0/MacVector-1.4.0-arm64.zip';

    // Case A: architecture mismatch in manifest must fail closed
    const wrongArchManifest = [
      'version: 1.4.0',
      'arch: x64',
      'path: MacVector-1.4.0-x64.zip',
      `sha512: ${validHash.base64}`,
      `size: ${validPayload.length}`,
    ].join('\n');

    const mismatchUpdater = createUpdater({
      currentVersion: '1.0.0',
      arch: 'arm64',
      platform: 'darwin',
      isPackaged: true,
      detectSigning: () => ({
        signed: true,
        status: 'signed_developer_id',
        authority: 'Developer ID Application: MacVector',
        teamId: 'TEAM123456',
        bundlePath: '/Applications/MacVector.app',
        reason: 'Verified',
      }),
      fetchBuffer: async (url) => {
        if (url === LATEST_RELEASE_API_URL) {
          return Buffer.from(JSON.stringify({
            tag_name: 'v1.4.0',
            html_url: RELEASES_PAGE_URL,
            assets: [{ name: 'latest-mac-arm64.yml', browser_download_url: manifestUrl }],
          }));
        }
        return Buffer.from(wrongArchManifest);
      },
    });

    const mismatchState = await mismatchUpdater.checkForUpdates();
    assert.equal(mismatchState.status, 'error');
    assert.match(mismatchState.error, /does not match running architecture/);

    // Case B: valid manifest -> requires confirmation -> tampered download rejected -> valid download succeeds
    const validManifest = [
      'version: 1.4.0',
      'arch: arm64',
      'path: MacVector-1.4.0-arm64.zip',
      `sha512: ${validHash.base64}`,
      `size: ${validPayload.length}`,
    ].join('\n');

    let tamperDownload = true;
    let applied = null;

    const signedUpdater = createUpdater({
      currentVersion: '1.0.0',
      arch: 'arm64',
      platform: 'darwin',
      isPackaged: true,
      stagingDir: dir,
      detectSigning: () => ({
        signed: true,
        status: 'signed_developer_id',
        authority: 'Developer ID Application: MacVector',
        teamId: 'TEAM123456',
        bundlePath: '/Applications/MacVector.app',
        reason: 'Verified',
      }),
      fetchBuffer: async (url) => {
        if (url === LATEST_RELEASE_API_URL) {
          return Buffer.from(JSON.stringify({
            tag_name: 'v1.4.0',
            html_url: 'https://github.com/engbatuhanarslan/mac-vector/releases/tag/v1.4.0',
            body: 'Bug fixes and improvements',
            assets: [
              { name: 'latest-mac-arm64.yml', browser_download_url: manifestUrl },
              { name: 'MacVector-1.4.0-arm64.zip', browser_download_url: zipUrl },
            ],
          }));
        }
        return Buffer.from(validManifest);
      },
      downloadFile: async (_url, destinationPath) => {
        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        fs.writeFileSync(
          destinationPath,
          tamperDownload ? Buffer.from('corrupted-bytes') : validPayload
        );
        return { filePath: destinationPath, bytes: validPayload.length };
      },
      applyUpdate: async (info) => {
        applied = info;
      },
    });

    const avail = await signedUpdater.checkForUpdates();
    assert.equal(avail.status, 'update_available');
    assert.equal(avail.availableVersion, '1.4.0');

    // Without explicit confirmation, download must be rejected
    await assert.rejects(signedUpdater.downloadUpdate(), /Explicit user confirmation/);

    // Tampered download must fail closed and delete the staged file
    await assert.rejects(signedUpdater.downloadUpdate({ confirmed: true }), /SHA-512 checksum mismatch/);
    assert.equal(fs.existsSync(path.join(dir, 'MacVector-1.4.0-arm64.zip')), false);

    // Valid download succeeds
    tamperDownload = false;
    await signedUpdater.checkForUpdates();
    const ready = await signedUpdater.downloadUpdate({ confirmed: true });
    assert.equal(ready.status, 'ready_to_install');
    assert.ok(fs.existsSync(ready.stagedPath));

    // Install without confirmation must be rejected
    await assert.rejects(signedUpdater.installUpdate(), /Explicit user confirmation/);

    // Confirmed install succeeds and invokes applyUpdate
    await signedUpdater.installUpdate({ confirmed: true });
    assert.equal(applied.version, '1.4.0');
    assert.equal(applied.arch, 'arm64');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. IPC sender validation & preload API exposure tests
// ---------------------------------------------------------------------------

test('main.cjs updater IPC handlers strictly validate event.sender against mainWindow.webContents', async () => {
  const handlers = new Map();
  const validSender = { send() {} };
  const fakeWindow = { webContents: validSender, isDestroyed: () => false };

  const electron = {
    app: {
      name: 'MacVector',
      isPackaged: false,
      getVersion: () => '1.0.0',
      whenReady: () => new Promise(() => {}),
      on: () => {},
      quit: () => {},
    },
    BrowserWindow: function BrowserWindow() {},
    Menu: { buildFromTemplate: (t) => t, setApplicationMenu: () => {} },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    shell: { openExternal: async () => {}, showItemInFolder: () => {} },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
  };

  const source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  vm.runInNewContext(source + '\nmainWindow = testWindow;', {
    require: (name) => (name === 'electron' ? electron : require(name)),
    __dirname,
    process,
    Buffer,
    console,
    setTimeout,
    testWindow: fakeWindow,
  });

  const getState = handlers.get('updater:get-state');
  const check = handlers.get('updater:check');
  assert.equal(typeof getState, 'function');
  assert.equal(typeof check, 'function');

  // Untrusted senders must be rejected
  assert.throws(() => getState({ sender: {} }), /Invalid updater state sender/);
  await assert.rejects(() => check({ sender: {} }), /Invalid updater check sender/);

  // Valid mainWindow sender succeeds
  const state = getState({ sender: validSender });
  assert.equal(state.status, 'unsigned_build');
  assert.equal(state.autoInstallAllowed, false);
});

test('preload.cjs exposes checkForUpdates, getUpdateState, and onUpdateState', () => {
  let exposedApi = null;
  const listeners = new Map();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8'), {
    process,
    require: () => ({
      contextBridge: {
        exposeInMainWorld: (_name, api) => {
          exposedApi = api;
        },
      },
      ipcRenderer: {
        invoke: async (channel) => channel,
        on: (channel, fn) => listeners.set(channel, fn),
        removeListener: (channel) => listeners.delete(channel),
        send: () => {},
      },
    }),
    window: { addEventListener: () => {} },
    document: { getElementById: () => null },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });

  assert.equal(typeof exposedApi.checkForUpdates, 'function');
  assert.equal(typeof exposedApi.getUpdateState, 'function');
  assert.equal(typeof exposedApi.onUpdateState, 'function');

  let received = null;
  const unsub = exposedApi.onUpdateState((s) => {
    received = s;
  });
  assert.equal(listeners.has('updater:state'), true);
  listeners.get('updater:state')({}, { status: 'unsigned_build' });
  assert.deepEqual(received, { status: 'unsigned_build' });
  unsub();
  assert.equal(listeners.has('updater:state'), false);
});
