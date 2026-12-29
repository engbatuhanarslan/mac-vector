const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function startup(loadError) {
  const windows = [];
  const errors = [];
  const child = new EventEmitter();
  class BrowserWindow extends EventEmitter {
    constructor({ show = true }) {
      super();
      this.visible = show;
      this.webContents = Object.assign(new EventEmitter(), { ipc: new EventEmitter() });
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
    app: { whenReady: () => new Promise(() => {}), on() {}, quit() {} },
    dialog: { showErrorBox: (_, message) => errors.push(message) },
  };
  const source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const done = vm.runInNewContext(source + `
    startPythonBackend = () => {
      backendProcess = child;
      return waitForBackend(8765, child);
    };
    launch();
  `, {
    __dirname, process, child, setTimeout, clearTimeout,
    require: name => {
      if (name === 'electron') return electron;
      if (name === 'http') return { get: (_, respond) => {
        child.once('healthy', () => respond({ statusCode: 200, resume() {} }));
        return Object.assign(new EventEmitter(), { setTimeout() {} });
      }};
      return require(name);
    },
  });
  return { child, windows, errors, done };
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
