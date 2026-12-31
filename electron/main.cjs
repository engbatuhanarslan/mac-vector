const { app, BrowserWindow, Menu, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const {
  RELEASES_PAGE_URL,
  assertAllowedUpdateUrl,
  createUpdater,
} = require('./updater.cjs');

let mainWindow = null;
let quitting = false;
let backendProcess = null;
// Set while the engine shuts down on Linux and Windows. Resolves when it has ended.
let backendExit = null;
const ENGINE_STOP_TIMEOUT_MS = 20000;
let backendPort = Number(process.env.MACVECTOR_PORT || 8765);
// New for every engine start. Only this process and the engine know it: the page never sees it.
let backendToken = '';
const TOKEN_HEADER = 'X-MacVector-Token';

function getAppVersionSafe() {
  if (app && typeof app.getVersion === 'function') {
    const ver = app.getVersion();
    if (ver) return ver;
  }
  try {
    return require('../package.json').version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function assertValidIpcSender(event, label = 'IPC') {
  if (!mainWindow || mainWindow.isDestroyed() || !event || event.sender !== mainWindow.webContents) {
    throw new Error(`Invalid ${label} sender`);
  }
}

const updater = createUpdater({
  currentVersion: getAppVersionSafe(),
  isPackaged: Boolean(app && app.isPackaged),
  execPath: process.execPath,
  onStateChange: (nextState) => {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents &&
      typeof mainWindow.webContents.send === 'function'
    ) {
      mainWindow.webContents.send('updater:state', nextState);
    }
  },
  applyUpdate: async ({ stagedPath }) => {
    if (shell && typeof shell.showItemInFolder === 'function') {
      shell.showItemInFolder(stagedPath);
    }
    if (app && typeof app.quit === 'function') {
      app.quit();
    }
  },
});

async function openSafeExternalReleaseUrl(url) {
  const safeUrl = assertAllowedUpdateUrl(url || RELEASES_PAGE_URL);
  if (shell && typeof shell.openExternal === 'function') {
    await shell.openExternal(safeUrl);
  }
}

async function checkForUpdatesInteractive() {
  const state = await updater.checkForUpdates();
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const signingLabel = state.signing.signed
    ? `Developer ID Signed (${state.signing.authority || 'Verified'})`
    : state.signing.status === 'dev_build'
      ? 'Development Build (Unsigned)'
      : 'Unsigned Build (Auto-Install Disabled)';

  const baseDetail = [
    `Current version: v${state.currentVersion} (${state.arch})`,
    `Signing status: ${signingLabel}`,
  ];

  if (state.status === 'error') {
    const res = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: 'Check for Updates',
      message: 'Could not check for MacVector updates.',
      detail: [...baseDetail, '', `Details: ${state.error || 'Unknown error'}`].join('\n'),
      buttons: ['Open GitHub Releases', 'Close'],
      defaultId: 1,
      cancelId: 1,
    });
    if (res.response === 0) {
      await openSafeExternalReleaseUrl(RELEASES_PAGE_URL);
    }
    return state;
  }

  if (!state.autoInstallAllowed) {
    const notesBlock = state.releaseNotes ? `\n\nRelease summary:\n${state.releaseNotes}` : '';
    const message = state.updateAvailable
      ? `MacVector v${state.availableVersion} is available (manual download required).`
      : 'MacVector is running an unsigned build.';
    const res = await dialog.showMessageBox(parent, {
      type: 'info',
      title: 'Check for Updates',
      message,
      detail: [
        ...baseDetail,
        state.updateAvailable ? `Latest release: v${state.availableVersion}` : 'Latest release: Up to date',
        '',
        'Automatic in-place updates are disabled on unsigned or development builds for security.',
        'Download signed releases manually from GitHub Releases.',
      ].join('\n') + notesBlock,
      buttons: ['Open GitHub Releases', 'Close'],
      defaultId: 0,
      cancelId: 1,
    });
    if (res.response === 0) {
      await openSafeExternalReleaseUrl(state.releaseUrl);
    }
    return state;
  }

  if (!state.updateAvailable) {
    await dialog.showMessageBox(parent, {
      type: 'info',
      title: 'Check for Updates',
      message: 'MacVector is up to date.',
      detail: baseDetail.join('\n'),
      buttons: ['OK'],
      defaultId: 0,
    });
    return state;
  }

  const notesBlock = state.releaseNotes ? `\n\nRelease summary:\n${state.releaseNotes}` : '';
  const downloadPrompt = await dialog.showMessageBox(parent, {
    type: 'info',
    title: 'Update Available',
    message: `MacVector v${state.availableVersion} is available.`,
    detail: [
      ...baseDetail,
      `Available version: v${state.availableVersion}`,
      '',
      'The archive will be downloaded over HTTPS from GitHub Releases and verified with SHA-512 before staging.',
    ].join('\n') + notesBlock,
    buttons: ['Download Update', 'Open GitHub Releases', 'Later'],
    defaultId: 0,
    cancelId: 2,
  });

  if (downloadPrompt.response === 1) {
    await openSafeExternalReleaseUrl(state.releaseUrl);
    return state;
  }
  if (downloadPrompt.response !== 0) {
    return state;
  }

  try {
    const stagedState = await updater.downloadUpdate({ confirmed: true });
    const installPrompt = await dialog.showMessageBox(parent, {
      type: 'question',
      title: 'Update Verified & Ready',
      message: `MacVector v${stagedState.availableVersion} passed SHA-512 verification.`,
      detail: [
        'Restarting will stop any active CAN measurement, cyclic TX, or logging session.',
        '',
        'Do you want to quit MacVector now and open the verified update archive?',
      ].join('\n'),
      buttons: ['Restart & Install', 'Install Later'],
      defaultId: 1,
      cancelId: 1,
    });
    if (installPrompt.response === 0) {
      await updater.installUpdate({ confirmed: true });
    }
    return updater.getState();
  } catch (error) {
    await dialog.showMessageBox(parent, {
      type: 'error',
      title: 'Update Failed Verification',
      message: 'MacVector rejected the update package.',
      detail: error.message || 'Update verification failed',
      buttons: ['OK'],
      defaultId: 0,
    });
    return updater.getState();
  }
}

function findFreePort(preferred) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(preferred, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', () => {
      const fallback = net.createServer();
      fallback.once('error', reject);
      fallback.listen(0, '127.0.0.1', () => {
        const addr = fallback.address();
        fallback.close(() => resolve(addr.port));
      });
    });
  });
}

function devUrl() {
  return app.isPackaged ? '' : process.env.MACVECTOR_DEV_URL || '';
}

// Adds the token to the workspace window's engine requests, including its WebSocket and downloads.
function authorizeWorkspaceRequests(webContents) {
  const engine = `127.0.0.1:${backendPort}`;
  webContents.session.webRequest.onBeforeSendHeaders(
    { urls: [`http://${engine}/*`, `ws://${engine}/*`] },
    (details, callback) => {
      if (details.webContentsId !== webContents.id) return callback({});
      return callback({ requestHeaders: { ...details.requestHeaders, [TOKEN_HEADER]: backendToken } });
    },
  );
}

// The window holds the preload bridge and engine access, so it must never show another site.
function keepOnWorkspace(webContents, workspaceUrl) {
  const { origin } = new URL(workspaceUrl);
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guard = (event) => {
    if (!URL.canParse(event.url) || new URL(event.url).origin !== origin) event.preventDefault();
  };
  webContents.on('will-navigate', guard);
  webContents.on('will-redirect', guard);
}

function waitForBackend(port, child, timeoutMs = 15000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let finished = false;
    const fail = error => {
      finished = true;
      reject(error);
    };
    child.once('error', fail);
    child.once('exit', (code, signal) => fail(new Error(
      `MacVector CAN engine exited during startup (${signal ?? code})`
    )));
    const check = () => {
      if (finished) return;
      const req = http.get({
        host: '127.0.0.1', port, path: '/api/health', headers: { [TOKEN_HEADER]: backendToken },
      }, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          finished = true;
          resolve();
        } else {
          retry();
        }
      });
      req.on('error', retry);
      req.setTimeout(1000, () => {
        req.destroy(new Error('Health check timed out'));
      });
    };
    const retry = () => {
      if (finished) return;
      if (Date.now() - started > timeoutMs) {
        fail(new Error('Timed out waiting for MacVector Python CAN engine'));
      } else {
        setTimeout(check, 200);
      }
    };
    check();
  });
}

async function startPythonBackend() {
  backendPort = await findFreePort(backendPort);
  process.env.MACVECTOR_PORT = String(backendPort);
  backendToken = crypto.randomBytes(32).toString('hex');

  const isPackaged = app.isPackaged;
  let cmd;
  let args;

  if (isPackaged) {
    const resources = process.resourcesPath;
    const binName = process.platform === 'win32' ? 'macvector-engine.exe' : 'macvector-engine';
    cmd = path.join(resources, 'backend', 'macvector-engine', binName);
    const sampleDir = path.join(resources, 'sample_dbc');
    const recDir = path.join(app.getPath('documents'), 'MacVector', 'Recordings');
    const staticDir = path.join(resources, 'frontend_dist');
    args = [
      '--host',
      '127.0.0.1',
      '--port',
      String(backendPort),
      '--sample-dbc-dir',
      sampleDir,
      '--recordings-dir',
      recDir,
      '--static-dir',
      staticDir,
    ];
  } else {
    const repoRoot = path.resolve(__dirname, '..');
    const [venvPy, systemPy] = process.platform === 'win32'
      ? [path.join(repoRoot, 'backend', '.venv', 'Scripts', 'python.exe'), 'python']
      : [path.join(repoRoot, 'backend', '.venv', 'bin', 'python'), 'python3'];
    cmd = fs.existsSync(venvPy) ? venvPy : systemPy;
    args = [
      path.join(repoRoot, 'backend', 'macvector_server.py'),
      '--host',
      '127.0.0.1',
      '--port',
      String(backendPort),
    ];
  }

  // Windows has no SIGTERM, so there the engine stops when its input closes.
  const stopsOnStdin = process.platform === 'win32';
  if (stopsOnStdin) args.push('--stop-on-stdin-close');

  backendProcess = spawn(cmd, args, {
    stdio: [stopsOnStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true, // The engine is a console program.
    env: {
      ...process.env,
      MACVECTOR_PORT: String(backendPort),
      MACVECTOR_API_TOKEN: backendToken,
      ...(devUrl() ? { MACVECTOR_ALLOWED_ORIGINS: new URL(devUrl()).origin } : {}),
    },
  });

  backendProcess.stdout.on('data', (chunk) => {
    process.stdout.write(`[macvector-engine] ${chunk}`);
  });
  backendProcess.stderr.on('data', (chunk) => {
    process.stderr.write(`[macvector-engine] ${chunk}`);
  });

  await waitForBackend(backendPort, backendProcess);
}

function stopPythonBackend() {
  if (backendProcess && !backendProcess.killed) {
    const engine = backendProcess;
    backendProcess = null;
    if (process.platform === 'darwin') {
      engine.kill('SIGTERM');
      return;
    }
    if (!engine.pid || engine.exitCode !== null || engine.signalCode !== null) return;
    // The app must outlive the engine: Windows ends child processes with their parent, and an
    // AppImage unmounts the engine's files. Ending early would lose the end of a recording.
    backendExit = new Promise(resolve => {
      const timer = setTimeout(() => {
        console.error('The MacVector engine did not stop in time and was ended');
        engine.kill('SIGKILL');
        resolve();
      }, ENGINE_STOP_TIMEOUT_MS);
      engine.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (process.platform === 'win32') {
      engine.stdin.on('error', () => {}); // It may have ended already.
      engine.stdin.end();
    } else {
      engine.kill('SIGTERM');
    }
  }
}

// Packaged Windows builds use the icon inside the .exe, and macOS uses the bundle icon.
function windowIcon() {
  if (process.platform === 'linux') return path.join(__dirname, '../assets/linux/icons/256x256.png');
  if (process.platform === 'win32' && !app.isPackaged) return path.join(__dirname, '../assets/win/MacVector.ico');
  return undefined;
}

function buildAppMenu() {
  const sendCmd = (cmd) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('menu:command', cmd);
    }
  };

  const template = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              {
                label: 'Check for Updates…',
                click: () => {
                  void checkForUpdatesInteractive();
                },
              },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Load DBC Database...',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const picked = await openNativeDbcDialog();
            if (picked && mainWindow) {
              await fetch(`http://127.0.0.1:${backendPort}/api/dbc/upload-text`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', [TOKEN_HEADER]: backendToken },
                body: JSON.stringify({
                  filename: picked.filename,
                  content: picked.content,
                  bind_channel: 'CAN1',
                }),
              });
              sendCmd('tab:candb');
            }
          },
        },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Measurement',
      submenu: [
        {
          label: 'Start / Stop Measurement',
          accelerator: 'CmdOrCtrl+R',
          click: () => sendCmd('toggle-measurement'),
        },
        {
          label: 'Clear Trace & Signal Buffers',
          accelerator: 'CmdOrCtrl+K',
          click: () => sendCmd('clear-trace'),
        },
      ],
    },
    {
      label: 'Workspace',
      submenu: [
        { label: 'Trace Monitor', accelerator: 'CmdOrCtrl+1', click: () => sendCmd('tab:trace') },
        { label: 'Graphics Plotter', accelerator: 'CmdOrCtrl+2', click: () => sendCmd('tab:graphics') },
        {
          label: 'Split: Trace + Graphics',
          accelerator: 'CmdOrCtrl+3',
          click: () => sendCmd('tab:split_trace_graphics'),
        },
        { label: 'CANdb++ Studio', accelerator: 'CmdOrCtrl+4', click: () => sendCmd('tab:candb') },
        { label: 'Transmit & Logging', accelerator: 'CmdOrCtrl+5', click: () => sendCmd('tab:transmit') },
        { label: 'Recording Review', accelerator: 'CmdOrCtrl+9', click: () => sendCmd('tab:recording_review') },
        { label: 'Bus & Hardware Config', click: () => sendCmd('tab:bus_config') },
        { type: 'separator' },
        { role: 'toggleDevTools' },
        { role: 'togglefullscreen' },
      ],
    },
    // macOS has About in the app menu. Updates are macOS only, so they have no item here.
    ...(process.platform === 'darwin' ? [] : [{ label: 'Help', submenu: [{ role: 'about' }] }]),
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function openNativeDbcDialog() {
  const result = await dialog.showOpenDialog({
    title: 'Open CAN Database (.dbc)',
    filters: [{ name: 'CAN Database', extensions: ['dbc'] }],
    properties: ['openFile'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const fullPath = result.filePaths[0];
  return {
    filename: path.basename(fullPath),
    content: fs.readFileSync(fullPath, 'utf-8'),
  };
}

ipcMain.handle('updater:get-state', (event) => {
  assertValidIpcSender(event, 'updater state');
  return updater.getState();
});

ipcMain.handle('updater:check', async (event) => {
  assertValidIpcSender(event, 'updater check');
  return updater.checkForUpdates();
});

ipcMain.handle('dialog:open-dbc', (event) => {
  assertValidIpcSender(event, 'open DBC');
  return openNativeDbcDialog();
});

ipcMain.handle('dialog:save-dbc', async (event, { defaultFilename, content }) => {
  assertValidIpcSender(event, 'save DBC');
  const result = await dialog.showSaveDialog({
    title: 'Save Modified DBC Database',
    defaultPath: defaultFilename || 'modified.dbc',
    filters: [{ name: 'CAN Database', extensions: ['dbc'] }],
  });
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, content, 'utf-8');
  return true;
});

ipcMain.handle('dialog:save-signal-export', async (event, { defaultFilename, bytes } = {}) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('Invalid signal export sender');
  }
  if (typeof defaultFilename !== 'string' ||
      defaultFilename !== path.basename(defaultFilename) ||
      !/^[^\\/\x00-\x1f]+\.(png|csv|pdf)$/i.test(defaultFilename)) {
    throw new TypeError('Signal export filename must be a PNG, CSV, or PDF basename');
  }
  if (Object.prototype.toString.call(bytes) !== '[object Uint8Array]' && !Buffer.isBuffer(bytes)) {
    throw new TypeError('Signal export bytes must be a Uint8Array');
  }

  const extension = path.extname(defaultFilename).slice(1).toLowerCase();
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Signal Export',
    defaultPath: defaultFilename,
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
  });
  if (result.canceled || !result.filePath) return false;
  if (path.extname(result.filePath).toLowerCase() !== `.${extension}`) {
    throw new Error(`Signal export destination must be a .${extension} file`);
  }
  fs.writeFileSync(result.filePath, Buffer.from(bytes));
  return true;
});

async function createWindow() {
  mainWindow = new BrowserWindow({
    show: false,
    width: 1460,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#0e1116',
    title: 'MacVector — Automotive CAN, CANdb++ & SAE J1939 Analyzer',
    icon: windowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const win = mainWindow;
  const url = devUrl() || `http://127.0.0.1:${backendPort}/`;
  authorizeWorkspaceRequests(win.webContents);
  keepOnWorkspace(win.webContents, url);
  let deadline;
  try {
    await new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('Timed out opening the MacVector workspace')), 30000);
      backendProcess.once('exit', (code, signal) =>
        reject(new Error(`MacVector CAN engine exited while opening the workspace (${signal ?? code})`)));
      win.webContents.ipc.once('workspace:ready', () => resolve());
      win.webContents.once('render-process-gone', (_, details) =>
        reject(new Error(`Workspace stopped during startup (${details.reason})`)));
      win.once('closed', () => reject(new Error('Workspace closed during startup')));
      win.loadURL(url).catch(reject);
    });
    if (!quitting) win.show();
  } finally {
    clearTimeout(deadline);
  }
}

async function launch() {
  let splash;
  try {
    splash = new BrowserWindow({
      width: 360, height: 280, frame: false, resizable: false,
      backgroundColor: '#0e1116', title: 'Starting MacVector', icon: windowIcon(),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    // Closing the startup window manually cancels the launch.
    splash.once('close', () => { if (!quitting) app.quit(); });
    await splash.loadFile(path.join(__dirname, 'launch.html'));
    if (quitting) return;
    await startPythonBackend();
    if (!quitting) await createWindow();
  } catch (error) {
    if (!quitting) {
      if (splash && !splash.isDestroyed()) splash.hide();
      dialog.showErrorBox('MacVector could not start', error.message);
      app.quit();
    }
  } finally {
    if (splash && !splash.isDestroyed()) splash.destroy();
  }
}

app.whenReady().then(async () => {
  // Packaged builds use the bundle icon. Development runs inside Electron.app.
  if (process.platform === 'darwin' && !app.isPackaged) {
    app.dock.setIcon(path.join(__dirname, '../assets/mac/MacVector.iconset/icon_512x512@2x.png'));
  }
  buildAppMenu();
  await launch();

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await launch();
    }
  });
});

app.on('before-quit', () => {
  quitting = true;
  stopPythonBackend();
});

// Windows are closed by now. Wait for the engine, then quit again.
app.on('will-quit', (event) => {
  if (!backendExit) return;
  event.preventDefault();
  const stopped = backendExit;
  backendExit = null;
  stopped.then(() => app.quit());
});

app.on('window-all-closed', () => {
  stopPythonBackend();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
