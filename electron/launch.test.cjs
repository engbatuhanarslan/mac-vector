const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function startup(loadError, { realStart = false, isPackaged = false, env = {} } = {}) {
  const spawns = [];
  const healthRequests = [];
  const windows = [];
  const errors = [];
  const child = new EventEmitter();
  class BrowserWindow extends EventEmitter {
    constructor({ show = true }) {
      super();
      this.visible = show;
      this.webContents = Object.assign(new EventEmitter(), {
        id: windows.length + 1,
        ipc: new EventEmitter(),
        session: { webRequest: { onBeforeSendHeaders: (filter, listener) => { this.filter = filter; this.authorize = listener; } } },
        setWindowOpenHandler: handler => { this.openWindow = handler; },
      });
      windows.push(this);
    }
    async loadFile(file) { assert.ok(fs.existsSync(file)); }
    async loadURL() { if (loadError) throw loadError; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.hide(); this.destroyed = true; }
    isDestroyed() { return !!this.destroyed; }
  }
  const electron = {
    BrowserWindow, ipcMain: { handle() {} },
    app: { isPackaged, whenReady: () => new Promise(() => {}), on() {}, quit() {}, getPath: () => '/tmp' },
    dialog: { showErrorBox: (_, message) => errors.push(message) },
  };
  const source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const done = vm.runInNewContext(source + (realStart ? '\nlaunch();' : `
    startPythonBackend = () => {
      backendProcess = child;
      return waitForBackend(8765, child);
    };
    launch();
  `), {
    __dirname, child, setTimeout, clearTimeout, URL,
    process: Object.assign(Object.create(process), { env: { ...env }, resourcesPath: '/app' }),
    require: name => {
      if (name === 'electron') return electron;
      if (name === 'child_process') return { ...require(name), spawn: (cmd, args, options) => {
        spawns.push({ cmd, args, env: options.env });
        return Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter() });
      }};
      if (name === 'http') return { get: (request, respond) => {
        healthRequests.push(request);
        child.once('healthy', () => respond({ statusCode: 200, resume() {} }));
        return Object.assign(new EventEmitter(), { setTimeout() {} });
      }};
      return require(name);
    },
  });
  return { child, windows, errors, done, spawns, healthRequests };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('launch stays visible through engine health and HTML load until workspace mounts', async () => {
  const { child, windows, errors, done } = startup();
  await tick();
  assert.equal(windows.length, 1);
  child.emit('healthy');
  await tick();
  const [splash, win] = windows;
  assert.ok(splash.visible);
  assert.equal(win.visible, false);
  win.webContents.ipc.emit('workspace:ready');
  await done;
  assert.ok(win.visible && splash.destroyed);
  assert.deepEqual(errors, []);
});

test('engine spawn errors replace the launch screen with the actual error', async () => {
  const { child, windows, errors, done } = startup();
  await tick();
  child.emit('error', new Error('spawn ENOENT'));
  await done;
  assert.deepEqual(errors, ['spawn ENOENT']);
  assert.ok(windows[0].destroyed);
});

test('navigation failure never shows a blank workspace', async () => {
  const { child, windows, errors, done } = startup(new Error('connection refused'));
  await tick();
  child.emit('healthy');
  await done;
  assert.deepEqual(errors, ['connection refused']);
  assert.ok(windows[0].destroyed && !windows[1].visible);
});

async function openWorkspace(options) {
  const app = startup(null, { realStart: true, ...options });
  while (!app.healthRequests.length) await tick();
  app.child.emit('healthy');
  while (app.windows.length < 2) await tick();
  await tick();
  app.win = app.windows[1];
  app.win.webContents.ipc.emit('workspace:ready');
  await app.done;
  assert.deepEqual(app.errors, []);
  return app;
}

test('every engine start gets its own token, shared with the engine only', async () => {
  const env = { PATH: '/usr/bin' };
  const [first, second] = [await openWorkspace({ env }), await openWorkspace({ env })];
  const token = first.spawns[0].env.MACVECTOR_API_TOKEN;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, second.spawns[0].env.MACVECTOR_API_TOKEN);
  assert.ok(!first.spawns[0].args.join(' ').includes(token), 'arguments are visible to other users');
  assert.equal(first.healthRequests[0].headers['X-MacVector-Token'], token);
  assert.equal(first.healthRequests[0].host, '127.0.0.1');
  assert.equal(first.spawns[0].env.MACVECTOR_ALLOWED_ORIGINS, undefined);
});

test('only the workspace window sends the token, and only to the engine', async () => {
  const { spawns, win } = await openWorkspace();
  const { MACVECTOR_API_TOKEN: token, MACVECTOR_PORT: port } = spawns[0].env;
  assert.deepEqual([...win.filter.urls], [`http://127.0.0.1:${port}/*`, `ws://127.0.0.1:${port}/*`]);
  const headersFor = webContentsId => {
    let result;
    win.authorize({ webContentsId, requestHeaders: { Accept: '*/*' } }, value => { result = value; });
    return result.requestHeaders;
  };
  assert.deepEqual({ ...headersFor(win.webContents.id) }, { Accept: '*/*', 'X-MacVector-Token': token });
  assert.equal(headersFor(win.webContents.id + 1), undefined);
  assert.equal(headersFor(undefined), undefined);
});

test('the workspace window never opens or follows another site', async () => {
  const { spawns, win } = await openWorkspace();
  assert.equal(win.openWindow({ url: 'https://example.com' }).action, 'deny');
  const engine = `http://127.0.0.1:${spawns[0].env.MACVECTOR_PORT}`;
  for (const name of ['will-navigate', 'will-redirect']) {
    for (const [url, blocked] of [
      [`${engine}/`, false],
      ['https://example.com/', true],
      ['http://127.0.0.1:1/', true],
      [`${engine}@example.com/`, true],
      ['file:///etc/passwd', true],
      ['not a url', true],
    ]) {
      let prevented = false;
      win.webContents.emit(name, { url, preventDefault: () => { prevented = true; } });
      assert.equal(prevented, blocked, `${name} ${url}`);
    }
  }
});

test('the dev server origin is allowed in development only', async () => {
  const env = { MACVECTOR_DEV_URL: 'http://127.0.0.1:5173/' };
  const dev = await openWorkspace({ env });
  assert.equal(dev.spawns[0].env.MACVECTOR_ALLOWED_ORIGINS, 'http://127.0.0.1:5173');
  const packaged = await openWorkspace({ env, isPackaged: true });
  assert.equal(packaged.spawns[0].env.MACVECTOR_ALLOWED_ORIGINS, undefined);
});

function runPreload(querySelector) {
  let observe = null;
  const sent = [];
  const root = { querySelector };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8'), {
    process,
    require: () => ({
      contextBridge: { exposeInMainWorld() {} },
      ipcRenderer: { send: name => sent.push(name) },
    }),
    window: { addEventListener: (_, callback) => callback() },
    document: { getElementById: () => root },
    MutationObserver: class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() { observe = null; }
    },
  });
  return { sent, triggerMutation: () => observe && observe(), isObserving: () => observe !== null };
}

test('preload only signals a mounted workspace, including when already present', () => {
  const readySelector = '[data-macvector-workspace="ready"]';
  for (const initial of [true, false]) {
    let mounted = initial;
    const harness = runPreload(selector => selector === readySelector && mounted);
    if (!initial) {
      assert.deepEqual(harness.sent, []);
      assert.equal(harness.isObserving(), true);
      mounted = true;
      harness.triggerMutation();
    }
    assert.equal(harness.isObserving(), false);
    assert.deepEqual(harness.sent, ['workspace:ready']);
  }
});

test('preload ignores unrelated classes and non-ready workspace states', () => {
  const falsePositiveSelectors = ['.app-shell', '.pulse-shell', '[data-macvector-workspace="loading"]', '#root'];
  const harness = runPreload(selector => falsePositiveSelectors.includes(selector));
  assert.deepEqual(harness.sent, []);
  assert.equal(harness.isObserving(), true);
  harness.triggerMutation();
  assert.deepEqual(harness.sent, []);
  assert.equal(harness.isObserving(), true);
});

test('preload readiness selector matches the mounted React root in App.tsx', () => {
  const preloadSource = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'App.tsx'), 'utf8');
  const match = preloadSource.match(/WORKSPACE_READY_SELECTOR\s*=\s*'\[([^\]=]+)="([^"]+)"\]'/);
  assert.ok(match, 'preload.cjs must define WORKSPACE_READY_SELECTOR as an attribute selector');
  const [, attrName, attrValue] = match;
  assert.match(appSource, new RegExp(`${attrName}="${attrValue}"`));
});

test('Electron Clear menu accelerator routes through renderer confirmation guard instead of clearing directly', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'App.tsx'), 'utf8');

  // Verify the native menu item uses CmdOrCtrl+K and dispatches clear-trace to renderer
  assert.match(
    mainSource,
    /label:\s*'Clear Trace & Signal Buffers'[\s\S]*?accelerator:\s*'CmdOrCtrl\+K'[\s\S]*?sendCmd\('clear-trace'\)/
  );
  // Verify renderer menu handler invokes the confirmation guard, not an unguarded immediate clear
  assert.match(appSource, /else if \(cmd === 'clear-trace'\) handleRequestClearBuffers\(\);/);
});
