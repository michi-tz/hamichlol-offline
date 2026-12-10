// The preload of the screen of the local edits (renderer/outbox.html). The
// screen's page has no Node.js and is isolated from this script: it gets only
// the calls below (window.outboxApi), each the one channel the main process
// takes from this screen alone (see handleFrom in main.js).

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('outboxApi', {
  state: () => ipcRenderer.invoke('outbox-state'),
  scan: () => ipcRenderer.invoke('outbox-scan'),
  describe: title => ipcRenderer.invoke('outbox-describe', title),
  // [{ title, localRev }]: the revisions the screen showed
  upload: chosen => ipcRenderer.invoke('outbox-upload', chosen),
  discard: title => ipcRenderer.invoke('outbox-discard', title),
  // Resolve a conflict in the local wiki's own edit page
  resolve: title => ipcRenderer.invoke('outbox-resolve', title),
  // The uploads the site merged (status.refreshes): import the page again
  // from the site, show the site's text against what was sent, take it off
  // the list
  refresh: title => ipcRenderer.invoke('outbox-refresh', title),
  refreshDiff: title => ipcRenderer.invoke('outbox-refresh-diff', title),
  refreshDismiss: title => ipcRenderer.invoke('outbox-refresh-dismiss', title),
  copy: title => ipcRenderer.invoke('outbox-copy', title),
  openSite: title => ipcRenderer.invoke('outbox-open-site', title),
  login: () => ipcRenderer.invoke('outbox-login'),
  close: () => ipcRenderer.invoke('hide-outbox'),
  // `listener(state)` with every update; not given the IPC event
  onState: listener => {
    ipcRenderer.on('outbox-state', (event, state) => listener(state));
  }
});
