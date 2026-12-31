const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const handlers = new Map();
const sender = {};
const window = { webContents: sender, isDestroyed: () => false };
let saveResult;
let saveOptions;
const electron = {
  app: { whenReady: () => new Promise(() => {}), on: () => {} },
  BrowserWindow: function BrowserWindow() {},
  Menu: {},
  dialog: { showSaveDialog: async (parent, options) => {
    assert.equal(parent, window);
    saveOptions = options;
    return saveResult;
  } },
  ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
};
const source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
vm.runInNewContext(source + '\nmainWindow = testWindow;', {
  require: (name) => name === 'electron' ? electron : require(name),
  __dirname, process, Buffer, console, setTimeout,
  testWindow: window,
});
const save = handlers.get('dialog:save-signal-export');

test('writes exact PNG, CSV, and PDF bytes to the selected file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macvector-export-'));
  try {
    for (const [extension, data] of [
      ['png', Uint8Array.from([0, 255, 137, 80, 78, 71])],
      ['csv', Uint8Array.from([97, 44, 98, 10, 0, 255])],
      ['pdf', Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a])],
    ]) {
      const destination = path.join(dir, `chosen.${extension}`);
      saveResult = { canceled: false, filePath: destination };
      assert.equal(await save({ sender }, { defaultFilename: `signal.${extension}`, bytes: data }), true);
      assert.deepEqual(fs.readFileSync(destination), Buffer.from(data));
      assert.equal(saveOptions.filters[0].extensions.length, 1);
      assert.equal(saveOptions.filters[0].extensions[0], extension);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancel returns false without writing', async () => {
  saveResult = { canceled: true, filePath: undefined };
  assert.equal(await save({ sender }, { defaultFilename: 'signal.csv', bytes: new Uint8Array([1]) }), false);
});

test('rejects invalid sender, filename, bytes, destination, and write failure', async () => {
  const valid = { defaultFilename: 'signal.csv', bytes: new Uint8Array([1]) };
  await assert.rejects(save({ sender: {} }, valid), /sender/);
  await assert.rejects(save({ sender }, { ...valid, defaultFilename: '../signal.csv' }), /filename/);
  await assert.rejects(save({ sender }, { ...valid, defaultFilename: '../report.pdf' }), /filename/);
  await assert.rejects(save({ sender }, { ...valid, defaultFilename: 'signal.txt' }), /filename/);
  await assert.rejects(save({ sender }, { ...valid, defaultFilename: 'report.html' }), /filename/);
  await assert.rejects(save({ sender }, { ...valid, defaultFilename: 'report.exe' }), /filename/);
  await assert.rejects(save({ sender }, { ...valid, bytes: [1] }), /Uint8Array/);
  saveResult = { canceled: false, filePath: path.join(os.tmpdir(), 'signal.png') };
  await assert.rejects(save({ sender }, valid), /destination/);
  saveResult = { canceled: false, filePath: path.join(os.tmpdir(), 'report.txt') };
  await assert.rejects(save({ sender }, { defaultFilename: 'capture_report.pdf', bytes: new Uint8Array([37, 80, 68, 70]) }), /destination/);
  saveResult = { canceled: false, filePath: path.join(os.tmpdir(), 'missing-macvector-export-dir', 'signal.csv') };
  await assert.rejects(save({ sender }, valid), /ENOENT/);
});

test('the DBC dialogs reject any other sender', async () => {
  await assert.rejects(async () => handlers.get('dialog:open-dbc')({ sender: {} }), /sender/);
  await assert.rejects(
    async () => handlers.get('dialog:save-dbc')({ sender: {} }, { defaultFilename: 'a.dbc', content: '' }),
    /sender/,
  );
});
