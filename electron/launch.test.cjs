const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function startup(loadError, { realStart = false, isPackaged = false, env = {}, platform = process.platform, venv = null, stopTimeout = null } = {}) {
  const spawns = [];
  const healthRequests = [];
  const windows = [];
  const errors = [];
  const handlers = {};
  const menus = [];
  let quits = 0;
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, exitCode: null, signalCode: null, signals: [],
    kill(signal) { this.killed = true; this.signals.push(signal); },
  });
  class BrowserWindow extends EventEmitter {
    constructor({ show = true, icon }) {
      super();
      this.icon = icon;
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
    app: {
      isPackaged, name: 'MacVector', whenReady: () => new Promise(() => {}), getPath: () => '/tmp',
      on: (name, handler) => { handlers[name] = handler; }, quit: () => { quits += 1; },
    },
    Menu: { buildFromTemplate: template => template, setApplicationMenu: menu => menus.push(menu) },
    dialog: { showErrorBox: (_, message) => errors.push(message) },
  };
  let source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  if (stopTimeout) source = source.replace(/(ENGINE_STOP_TIMEOUT_MS = )\d+/, `$1${stopTimeout}`);
  const done = vm.runInNewContext(source + (realStart ? '\nbuildAppMenu();\nlaunch();' : `
    startPythonBackend = () => {
      backendProcess = child;
      return waitForBackend(8765, child);
    };
    launch();
  `), {
    __dirname, child, setTimeout, clearTimeout, URL, console: { error() {} },
    process: Object.create(process, Object.getOwnPropertyDescriptors({ platform, env: { ...env }, resourcesPath: '/app' })),
    require: name => {
      if (name === 'electron') return electron;
      if (name === 'fs' && venv) return { ...fs, existsSync: file => file === venv };
      if (name === 'child_process') return { ...require(name), spawn: (cmd, args, options) => {
        spawns.push({ cmd, args, env: options.env, options });
        const stdin = Object.assign(new EventEmitter(), { ended: false, end() { this.ended = true; } });
        return Object.assign(child, {
          stdin: options.stdio[0] === 'pipe' ? stdin : null, stdout: new EventEmitter(), stderr: new EventEmitter(),
        });
      }};
      if (name === 'http') return { get: (request, respond) => {
        healthRequests.push(request);
        child.once('healthy', () => respond({ statusCode: 200, resume() {} }));
        return Object.assign(new EventEmitter(), { setTimeout() {} });
      }};
      return require(name);
    },
  });
  return { child, windows, errors, done, spawns, healthRequests, handlers, menus, quitCount: () => quits };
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

const repoRoot = path.resolve(__dirname, '..');

test('development uses the virtual environment Python of each system', async () => {
  for (const [platform, relative, fallback] of [
    ['darwin', 'backend/.venv/bin/python', 'python3'],
    ['linux', 'backend/.venv/bin/python', 'python3'],
    ['win32', 'backend/.venv/Scripts/python.exe', 'python'],
  ]) {
    const venv = path.join(repoRoot, relative);
    assert.equal((await openWorkspace({ platform, venv })).spawns[0].cmd, venv);
    assert.equal((await openWorkspace({ platform, venv: '/missing' })).spawns[0].cmd, fallback);
  }
});

test('packaged builds start the bundled engine without a console window', async () => {
  for (const [platform, name] of [
    ['darwin', 'macvector-engine'], ['linux', 'macvector-engine'], ['win32', 'macvector-engine.exe'],
  ]) {
    const { spawns } = await openWorkspace({ platform, isPackaged: true });
    assert.equal(spawns[0].cmd, path.join('/app', 'backend', 'macvector-engine', name));
    assert.equal(spawns[0].options.windowsHide, true);
  }
});

function quit(app) {
  let prevented = false;
  app.handlers['before-quit']();
  app.handlers['will-quit']({ preventDefault: () => { prevented = true; } });
  return prevented;
}

test('quitting on macOS signals the engine and does not wait', async () => {
  const app = await openWorkspace({ platform: 'darwin' });
  assert.equal(app.spawns[0].options.stdio[0], 'ignore');
  assert.ok(!app.spawns[0].args.includes('--stop-on-stdin-close'));
  assert.equal(quit(app), false);
  assert.deepEqual(app.child.signals, ['SIGTERM']);
});

test('quitting on Linux and Windows waits until the engine has finished', async () => {
  for (const platform of ['linux', 'win32']) {
    const app = await openWorkspace({ platform });
    assert.equal(app.spawns[0].args.includes('--stop-on-stdin-close'), platform === 'win32');
    assert.equal(quit(app), true, platform);
    // On Windows any signal ends the engine at once and loses the recording.
    assert.deepEqual(app.child.signals, platform === 'win32' ? [] : ['SIGTERM']);
    if (platform === 'win32') assert.equal(app.child.stdin.ended, true);
    await tick();
    assert.equal(app.quitCount(), 0, 'must not quit while the engine is still writing');
    app.child.emit('exit', 0, null);
    await tick();
    assert.equal(app.quitCount(), 1);
    assert.equal(quit(app), false, 'the second quit goes through');
  }
});

test('an engine that does not stop in time is ended, so quitting never hangs', async () => {
  for (const platform of ['linux', 'win32']) {
    const app = await openWorkspace({ platform, stopTimeout: 5 });
    assert.equal(quit(app), true);
    while (!app.quitCount()) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(app.child.signals.at(-1), 'SIGKILL');
  }
});

test('quitting does not wait for an engine that has already ended', async () => {
  for (const platform of ['linux', 'win32']) {
    const app = await openWorkspace({ platform });
    app.child.exitCode = 1;
    assert.equal(quit(app), false);
  }
});

test('Linux and Windows get Quit and About, and no update item', async () => {
  const items = menu => menu.flatMap(({ submenu }) => [...submenu]);
  for (const platform of ['linux', 'win32']) {
    const { menus: [menu] } = await openWorkspace({ platform });
    assert.deepEqual(menu.map(({ label }) => label).join(), 'File,Measurement,Workspace,Help');
    assert.ok(items(menu).some(({ role }) => role === 'quit'));
    assert.ok(items(menu).some(({ role }) => role === 'about'));
    assert.ok(!items(menu).some(({ label = '' }) => /update/i.test(label)));
  }
  const { menus: [mac] } = await openWorkspace({ platform: 'darwin' });
  assert.deepEqual(mac.map(({ label }) => label).join(), 'MacVector,File,Measurement,Workspace');
  assert.ok(items(mac).some(({ label = '' }) => /update/i.test(label)));
});

test('windows have an icon where the system does not provide one', async () => {
  for (const [platform, isPackaged, expected] of [
    ['darwin', true, undefined], ['darwin', false, undefined], ['win32', true, undefined],
    ['win32', false, 'assets/win/MacVector.ico'], ['linux', true, 'assets/linux/icons/256x256.png'],
  ]) {
    const { windows } = await openWorkspace({ platform, isPackaged });
    for (const { icon } of windows) {
      assert.equal(icon, expected && path.join(repoRoot, expected));
      if (icon) assert.ok(fs.existsSync(icon));
    }
  }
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
