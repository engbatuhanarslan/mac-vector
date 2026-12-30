const { contextBridge, ipcRenderer } = require('electron');

const backendPort = process.env.MACVECTOR_PORT || '8765';

contextBridge.exposeInMainWorld('macvectorDesktop', {
  apiBaseUrl: `http://127.0.0.1:${backendPort}`,
  openDbcDialog: () => ipcRenderer.invoke('dialog:open-dbc'),
  saveDbcDialog: (defaultFilename, content) =>
    ipcRenderer.invoke('dialog:save-dbc', { defaultFilename, content }),
  saveSignalExport: (defaultFilename, bytes) =>
    ipcRenderer.invoke('dialog:save-signal-export', { defaultFilename, bytes }),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  getUpdateState: () => ipcRenderer.invoke('updater:get-state'),
  onUpdateState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('updater:state', handler);
    return () => ipcRenderer.removeListener('updater:state', handler);
  },
  onMenuCommand: (callback) => {
    const handler = (_event, command) => callback(command);
    ipcRenderer.on('menu:command', handler);
    return () => ipcRenderer.removeListener('menu:command', handler);
  },
});

const WORKSPACE_READY_SELECTOR = '[data-macvector-workspace="ready"]';

// The HTML shell may finish loading before React commits the workspace.
window.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('root');
  if (!root) return;
  const observer = new MutationObserver(checkWorkspace);
  function checkWorkspace() {
    if (!root.querySelector(WORKSPACE_READY_SELECTOR)) return;
    observer.disconnect();
    ipcRenderer.send('workspace:ready');
  }
  observer.observe(root, { childList: true });
  checkWorkspace();
}, { once: true });
