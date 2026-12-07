const electron = require('electron');
const { app, BrowserWindow, Menu, ipcMain, net, shell, dialog } = electron;
const fs = require('fs');
const path = require('path');
const serverManager = require('./server-manager');
const { APP_NAME, buildMenuTemplate } = require('./menu');
const { WikiView, WIKI_BAR_HEIGHT } = require('./wiki-view');
const { NotificationsPanel, isRightToLeft } = require('./notifications-panel');
const syncPackages = require('./sync/packages');
const syncBackground = require('./sync/background');
const siteApi = require('./sync/remote-api');
const account = require('./sync/account');
const notifications = require('./sync/notifications');
const outbox = require('./sync/outbox');

// Starting and stopping are looked up on the module at each call rather than
// bound here, so tests can make them fail (e.g. a stop that leaves the servers
// running, which is otherwise hard to bring about)
const { setDataPath, setFetch, isDevMode, removeDevStandIns, getPaths, getStatus, cleanupStaleProcesses, downloadServers, installMediaWiki } = serverManager;

// Matches the page's background, so the window never flashes white
const WINDOW_BACKGROUND = '#f4f6fa';
const ZOOM_STEP = 0.5;
const MAX_ZOOM_LEVEL = 5;

let mainWindow;
let isQuitting = false;

// What the app is doing now, shared by the page, the menu and the wiki view.
// `busy` is the operation in progress (only one at a time); `error` is the
// failure of the last one: { action, message }. `progress` is what the
// operation in progress is doing now, for those that say (the import).
const appState = { busy: null, error: null, progress: null };
// The side panel of the notifications: { open, tab } (tab: 'alert' or 'message')
const panel = { open: false, tab: 'alert' };
// Whether the servers were running at the last update, to notice a crash
let serversWereRunning = false;

// The panel of alerts and messages, laid over the window (and the wiki).
// The window is mirrored when Chromium's interface language is written right
// to left (it runs in Hebrew: see the 'lang' switch below).
const notificationsPanel = new NotificationsPanel({
  mirrored: () => isRightToLeft(app.isReady() ? app.getLocale() : 'he'),
  top: () => (wikiView.isShown() ? WIKI_BAR_HEIGHT : 0)
});

const wikiView = new WikiView({
  onChange: () => {
    updateWindowTitle();
    sendToPage('wiki-changed', wikiView.describe());
  }
});

// Hebrew user interface for what Chromium draws itself: the menu bar (right to
// left), context menus, dialogs and form validation messages
if (app.commandLine) {
  app.commandLine.appendSwitch('lang', 'he');
}

// Servers, MediaWiki and the database must live in a writable location.
// The install directory (process.resourcesPath) is usually read-only.
// Dev mode keeps its stand-in files in a folder of its own: in the real data
// folder they would look like downloaded servers, and starting those fails.
setDataPath(process.env.HAMICHLOL_DATA_DIR || path.join(app.getPath('userData'), isDevMode() ? 'data-dev' : 'data'));

// Download through Chromium's network stack rather than Node's: it uses the
// proxy and the certificates configured on the computer, which matters behind
// content filters and corporate proxies.
setFetch((url, options) => net.fetch(url, options));
// Named in downloads from Wikimedia's servers, with a way to reach the
// project, as their User-Agent policy asks (see server-manager). The owner
// chose the public repository as the contact (December 2026).
const PROJECT_URL = 'https://github.com/michi-tz/hamichlol-offline';
serverManager.setUserAgent(`HamichlolOffline/${app.getVersion()} (${PROJECT_URL})`);
siteApi.setFetch((url, options) => net.fetch(url, options));
siteApi.setUserAgent(`HamichlolOffline/${app.getVersion()} (desktop app)`);

// The account on the site. In dev mode the app reaches no site, unless it is
// pointed at a test site (HAMICHLOL_SITE_URL).
account.configure({
  dataPath: () => getPaths().dataPath,
  safeStorage: electron.safeStorage || null,
  openExternal: url => shell.openExternal(url),
  canReachSite: () => !isDevMode() || Boolean(process.env.HAMICHLOL_SITE_URL)
});

// The notifications of the account, announced by the system
notifications.configure({
  dataPath: () => getPaths().dataPath,
  notify: ({ title, body }) => {
    const { Notification } = electron;
    if (!Notification || !Notification.isSupported()) {
      return;
    }
    // Kept, so its click handler is not collected while it is shown
    lastToast = new Notification({ title, body });
    lastToast.on('click', () => {
      // On macOS the app goes on (and checks) after its last window closed:
      // a window is opened again for the panel
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
      } else {
        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }
        mainWindow.focus();
      }
      openNotifications();
    });
    lastToast.show();
  }
});
let lastToast = null;


function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 760,
    minHeight: 560,
    title: APP_NAME,
    backgroundColor: WINDOW_BACKGROUND,
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  const window = mainWindow;
  window.once('ready-to-show', () => window.show());
  // The title follows the wiki page; the app page's own <title> must not reset it
  window.on('page-title-updated', event => event.preventDefault());
  window.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  window.webContents.on('did-finish-load', () => syncState());
  window.on('closed', () => {
    if (wikiView.window === window) {
      wikiView.hide();
    }
    if (notificationsPanel.window === window) {
      notificationsPanel.hide();
      panel.open = false;
    }
    if (mainWindow === window) {
      mainWindow = null;
    }
  });
}

function setupApp() {
  app.whenReady().then(async () => {
    // Before the page asks for the status: stand-ins an earlier version's dev
    // mode left in the real data folder would pass for downloaded servers
    await removeDevStandIns().catch(error => console.error('Failed to remove dev mode leftovers:', error));
    // An upgrade of MediaWiki that a crash cut off is finished or undone before
    // the page sees the wiki; the page says when one was undone
    await serverManager.recoverInterruptedUpgrade().then(recovered => {
      if (recovered && !recovered.completed) {
        appState.error = {
          action: 'upgrade',
          message: `השדרוג ל-MediaWiki ${recovered.to} הופסק באמצע. הוויקי הוחזר לגרסה ${recovered.from}, ואפשר לנסות לשדרג שוב`
        };
      }
    }, error => {
      console.error('Failed to recover an interrupted MediaWiki upgrade:', error);
      appState.error = { action: 'upgrade', message: error.message };
    });
    // So is an update of the app's settings: the wiki is put back as it was
    // before it, which the page shows (with sync blocked) from the status
    if (!appState.error) {
      await serverManager.recoverInterruptedSettingsUpdate().catch(error => {
        console.error('Failed to recover an interrupted update of the wiki settings:', error);
        appState.error = { action: 'settings', message: error.message };
      });
    }
    // Stop servers left running by a previous run that crashed or was killed
    cleanupStaleProcesses().catch(error => console.error('Failed to clean up leftover servers:', error));
    // Windows shows notifications only of an app with an id: the installed
    // app's (the installer sets the same), or the Electron program's when it
    // runs from the sources (npm start), as Electron's documentation advises
    if (process.platform === 'win32' && app.setAppUserModelId) {
      app.setAppUserModelId(app.isPackaged ? 'com.hamichlol.offline' : process.execPath);
    }
    createWindow();
    syncState();
    followAccount();
    // Which MediaWiki release a download or an upgrade would get, for the
    // setup screen, when one is to come; without a connection the pinned one
    // is named, and nothing waits for it
    const startStatus = getStatus();
    if (startStatus.tools.mediawiki.source === 'download' || startStatus.upgrade) {
      serverManager.checkMediaWikiRelease().then(() => syncState(), error => console.error('MediaWiki release check failed:', error.message));
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('second-instance', () => {
    if (!mainWindow) {
      // On macOS the app keeps running after its last window was closed
      if (app.isReady()) {
        createWindow();
      }
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  // Wait for the servers to shut down before the app exits, so MySQL is not left
  // running in the background or killed mid-write.
  app.on('before-quit', async (event) => {
    if (isQuitting) {
      return;
    }
    event.preventDefault();
    isQuitting = true;
    account.cancelLogin();
    notifications.stop();
    try {
      await serverManager.stopServers();
    } catch (error) {
      console.error('Failed to stop servers on quit:', error);
    }
    app.quit();
  });

  // A server that stops on its own (crash, killed from outside)
  serverManager.events.on('change', () => syncState());
  // The work an import leaves for the background starts, moves on or ends
  syncBackground.events.on('change', () => syncState());
  // Logged in or out, or a login starts or ends; notifications are checked
  // while the user is logged in
  account.events.on('change', () => {
    followAccount();
    // Nothing to show once logged out
    if (!account.getStatus().loggedIn) {
      closeNotifications();
    }
    syncState();
  });
  notifications.events.on('change', () => {
    syncState();
    sendNotifications();
  });
  // The local edits waiting to be uploaded were looked for, or changed
  outbox.events.on('change', () => syncState());
}

function sendToPage(channel, message) {
  // The window may be closed while a long operation is still running
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, message);
  }
}

// Everything the page needs to draw itself
function currentState() {
  return {
    ...getStatus(),
    busy: appState.busy,
    error: appState.error,
    progress: appState.progress,
    wikiShown: wikiView.isShown(),
    // The background work of imports: { phase, label, pending, lastError }
    syncWork: syncBackground.getStatus(),
    // The account on the site (see account.getStatus)
    account: account.getStatus(),
    // Its notifications, without the list (see notifications.getStatus)
    notifications: notificationSummary(),
    // The local edits waiting to be uploaded: { pending, conflicts, busy, problem }
    outbox: outboxSummary()
  };
}

// Bring the wiki view, the menu and the page in line with the servers' state.
// Called after every operation and whenever a server exits.
function syncState() {
  const status = getStatus();

  if (serversWereRunning && !status.running && !appState.busy) {
    appState.error = { action: 'crash', message: 'השרתים נעצרו באופן בלתי צפוי. אפשר להפעיל אותם שוב.' };
  }
  serversWereRunning = status.running;

  // Work an import left (it goes on after a restart of the app); the
  // operations stop it themselves when they need to
  if (status.running && !appState.busy) {
    syncBackground.start();
  }

  if (status.running && mainWindow && !mainWindow.isDestroyed()) {
    wikiView.show(mainWindow, status.phpPort);
  } else {
    wikiView.hide();
  }
  // Kept above the wiki, and below the bar while the wiki is shown
  if (panel.open && notificationsPanel.isShown() && mainWindow && !mainWindow.isDestroyed()) {
    notificationsPanel.show(mainWindow);
  }
  updateWindowTitle();
  updateMenu(status);
  sendToPage('state-changed', currentState());
}

function updateWindowTitle() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  const { title } = wikiView.describe();
  mainWindow.setTitle(title ? `${title} – ${APP_NAME}` : APP_NAME);
}

// The web page the view commands act on: the wiki while it is shown
function targetContents() {
  if (wikiView.isShown()) {
    return wikiView.webContents;
  }
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
}

function changeZoom(change) {
  const contents = targetContents();
  if (!contents) {
    return;
  }
  const level = change === null ? 0 : contents.getZoomLevel() + change;
  contents.setZoomLevel(Math.max(-MAX_ZOOM_LEVEL, Math.min(MAX_ZOOM_LEVEL, level)));
}

// ---------------------------------------------------------------------------
// Operations. The page's buttons (through IPC) and the menu run the same code.
// ---------------------------------------------------------------------------
//
// The page draws its status line from the state sent with 'state-changed'
// (busy, error, running), whoever started the operation: its own buttons, the
// menu, or a server that stopped by itself. No separate status texts are
// pushed: such a text could arrive after the state it belongs to and leave a
// stale status. Messages on one channel arrive in the order they were sent.

async function runOperation(action, task, errorLabel) {
  if (appState.busy) {
    return { success: false, error: 'פעולה אחרת עדיין מתבצעת. יש להמתין לסיומה' };
  }
  appState.busy = action;
  appState.error = null;
  syncState();
  try {
    const result = await task();
    return { success: true, ...result };
  } catch (error) {
    // The message never holds passwords (see server-manager's runInstaller)
    console.error(`${errorLabel}:`, error.message);
    appState.error = { action, message: error.message };
    return { success: false, error: error.message };
  } finally {
    appState.busy = null;
    appState.progress = null;
    // Servers started or stopped by the operation itself are no surprise
    serversWereRunning = getStatus().running;
    syncState();
  }
}

// Start the servers; then, without waiting, look for a newer PHP release,
// which is used from the next start, and for local edits waiting to be
// uploaded (made while the app last ran)
async function startServers() {
  const result = await serverManager.startServers();
  serverManager.updatePhp().catch(error => console.error('PHP update check failed:', error.message));
  outbox.scan().catch(error => console.error('Looking for local edits failed:', error.message));
  return result;
}

const operations = {
  download: () => runOperation('download', async () => {
    await downloadServers();
  }, 'Failed to download servers'),

  install: config => runOperation('install', async () => {
    await installMediaWiki(config);
  }, 'Failed to install MediaWiki'),

  start: () => runOperation('start', async () => {
    return startServers();
  }, 'Failed to start servers'),

  stop: () => runOperation('stop', async () => {
    await serverManager.stopServers();
  }, 'Failed to stop servers'),

  restart: () => runOperation('restart', async () => {
    await serverManager.stopServers();
    return startServers();
  }, 'Failed to restart servers'),

  // The servers are stopped for the upgrade and started again afterwards if
  // they were running, also when it failed: the old wiki is then left in place
  upgrade: () => runOperation('upgrade', async () => {
    const wasRunning = getStatus().running;
    if (wasRunning) {
      await serverManager.stopServers();
    }
    try {
      await serverManager.upgradeMediaWiki();
    } catch (error) {
      if (wasRunning) {
        await startServers().catch(startError => console.error('Failed to restart servers:', startError.message));
      }
      throw error;
    }
    return wasRunning ? startServers() : undefined;
  }, 'Failed to upgrade MediaWiki'),

  // After a failed update of the app's settings the wiki runs as it was, and
  // the update is only tried again for other settings; this tries it now. The
  // servers are (re)started for it, since it runs before the wiki starts.
  retrySettings: () => runOperation('retrySettings', async () => {
    serverManager.retrySettingsUpdate();
    if (getStatus().running) {
      await serverManager.stopServers();
    }
    return startServers();
  }, 'Failed to update the wiki settings'),

  // Import pages from an export of the site (Special:Export) into the wiki
  importFile: file => runOperation('import', async () => {
    const result = await syncPackages.importExportFile(file, {
      onProgress: text => {
        appState.progress = text;
        syncState();
      }
    });
    return { imported: result };
  }, 'Failed to import pages')
};

// Check the notifications while the user is logged in
function followAccount() {
  if (account.getStatus().loggedIn) {
    notifications.start();
  } else {
    notifications.stop();
  }
}

// The counts for the menu and the bar; the lists go to the panel alone
// (sendNotifications), not with every state update
function notificationSummary() {
  const { loggedIn, unread, unreadBySection, lastCheck, checking, problem } = notifications.getStatus();
  return { loggedIn, unread, unreadBySection, lastCheck, checking, problem, panel: { ...panel } };
}

// The counts of the local edits waiting to be uploaded, without the list
function outboxSummary() {
  try {
    const { pending, conflicts, busy, problem } = outbox.getStatus();
    return { pending, conflicts, busy, problem };
  } catch (error) {
    console.error('Failed to read the local edits waiting to be uploaded:', error.message);
    return { pending: 0, conflicts: 0, busy: null, problem: error.message };
  }
}

function panelState() {
  return { tab: panel.tab, list: notifications.getStatus() };
}

function sendNotifications() {
  const contents = notificationsPanel.webContents;
  if (panel.open && contents && !contents.isDestroyed()) {
    contents.send('panel-state', panelState());
  }
}

// Open the panel over the main window at `tab` (by default the kind with
// unread notifications, alerts first), or close it. The keyboard goes to the
// panel, and back to the wiki when it closes.
function openNotifications(tab = null) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  const { unreadBySection } = notifications.getStatus();
  panel.tab = tab || (unreadBySection.alert === 0 && unreadBySection.message > 0 ? 'message' : panel.open ? panel.tab : 'alert');
  panel.open = true;
  notificationsPanel.show(mainWindow);
  notificationsPanel.focus();
  syncState();
  sendNotifications();
}

function closeNotifications() {
  if (!panel.open) {
    return;
  }
  panel.open = false;
  notificationsPanel.hide();
  // The keyboard back to what the panel lay over
  if (wikiView.isShown()) {
    wikiView.focus();
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.focus();
  }
  syncState();
}

// Log in to the site in the user's browser, and say how it went
async function loginToSite() {
  try {
    const { username } = await account.login();
    const kept = account.getStatus().persistent
      ? ''
      : '\nמערכת ההפעלה אינה מאפשרת לשמור את פרטי ההתחברות מוצפנים, ולכן יהיה צורך להתחבר שוב בהפעלה הבאה של האפליקציה.';
    await showMessage({ type: 'info', title: 'מחובר לאתר', message: `מחובר לאתר המכלול בתור ${username}`, detail: kept.trim() || undefined, buttons: ['סגור'] });
    return { success: true, username };
  } catch (error) {
    if (!error.cancelled && !isQuitting) {
      console.error('Login to the site failed:', error.message);
      await showMessage({ type: 'error', title: 'ההתחברות נכשלה', message: 'ההתחברות לאתר נכשלה', detail: error.message, buttons: ['סגור'] });
    }
    return { success: false, error: error.message, cancelled: Boolean(error.cancelled) };
  }
}

function showMessage(options) {
  const shown = mainWindow && !mainWindow.isDestroyed()
    ? dialog.showMessageBox(mainWindow, options)
    : dialog.showMessageBox(options);
  return Promise.resolve(shown).catch(error => console.error('Failed to show a message box:', error));
}

// Ask for the file, import it, and say how it went. The failure is also shown
// in the status line, like any operation's.
async function chooseAndImportFile() {
  const options = {
    title: 'ייבוא דפים מקובץ ייצוא של אתר המכלול',
    buttonLabel: 'ייבוא',
    properties: ['openFile'],
    filters: [
      { name: 'ייצוא XML של מדיה־ויקי', extensions: ['xml', 'gz'] },
      { name: 'כל הקבצים', extensions: ['*'] }
    ]
  };
  const { canceled, filePaths } = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);
  if (canceled || !filePaths || filePaths.length === 0) {
    return { success: false, canceled: true };
  }
  const result = await operations.importFile(filePaths[0]);
  // Closing the app stops an import in progress; no message about it then
  if (isQuitting) {
    return result;
  }
  if (result.success) {
    const { pages, added, updated } = result.imported;
    await showMessage({
      type: 'info',
      title: 'הייבוא הסתיים',
      message: `יובאו ${pages.toLocaleString('he-IL')} דפים`,
      detail: `${added.toLocaleString('he-IL')} מהם חדשים בוויקי המקומי, ו-${updated.toLocaleString('he-IL')} עודכנו לגרסה חדשה יותר.\n` +
        'אפשר לקרוא אותם כבר עכשיו. הקטגוריות, "דפים המקושרים לכאן" והחיפוש מתעדכנים ברקע, ועד שהעדכון יסתיים הם חלקיים.',
      buttons: ['סגור']
    });
  } else if (!result.canceled) {
    await showMessage({ type: 'error', title: 'הייבוא נכשל', message: 'הייבוא נכשל', detail: result.error, buttons: ['סגור'] });
  }
  return result;
}

const menuActions = {
  start: () => operations.start(),
  stop: () => operations.stop(),
  restart: () => operations.restart(),
  upgrade: () => operations.upgrade(),
  retrySettings: () => operations.retrySettings(),
  importFile: () => chooseAndImportFile(),
  login: () => loginToSite(),
  cancelLogin: () => account.cancelLogin(),
  logout: () => account.logout(),
  showNotifications: () => (panel.open ? closeNotifications() : openNotifications()),
  quit: () => app.quit(),
  wikiHome: () => wikiView.goHome(),
  wikiBack: () => wikiView.goBack(),
  wikiForward: () => wikiView.goForward(),
  wikiReload: () => wikiView.reload(),
  wikiOpenExternal: () => wikiView.openInBrowser(),
  zoomIn: () => changeZoom(ZOOM_STEP),
  zoomOut: () => changeZoom(-ZOOM_STEP),
  zoomReset: () => changeZoom(null),
  toggleDevTools: () => {
    const contents = targetContents();
    if (contents) {
      contents.toggleDevTools();
    }
  },
  about: () => {
    const options = {
      type: 'info',
      title: 'אודות',
      message: APP_NAME,
      detail: `גרסה ${app.getVersion()}\nאתר המכלול במחשב שלך, גם בלי חיבור לאינטרנט.`,
      buttons: ['סגור']
    };
    const shown = mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBox(mainWindow, options)
      : dialog.showMessageBox(options);
    return Promise.resolve(shown).catch(error => console.error('Failed to show the about box:', error));
  },
  openDataFolder: async () => {
    const { dataPath } = getPaths();
    fs.mkdirSync(dataPath, { recursive: true });
    const problem = await shell.openPath(dataPath);
    if (problem) {
      console.error(`Failed to open ${dataPath}: ${problem}`);
    }
  }
};

function updateMenu(status = getStatus()) {
  const template = buildMenuTemplate(
    {
      installed: status.installed,
      running: status.running,
      busy: appState.busy,
      wikiShown: wikiView.isShown(),
      upgrade: status.upgrade,
      syncBlocked: status.syncBlocked,
      devMode: status.devMode,
      account: account.getStatus(),
      notifications: notificationSummary(),
      outbox: outboxSummary()
    },
    menuActions
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Two instances would fight over the same database files and ports, so a
// second instance only focuses the existing window and exits.
if (app.requestSingleInstanceLock()) {
  setupApp();
} else {
  app.quit();
}

// IPC handlers for communication with renderer process
ipcMain.handle('get-status', () => currentState());

// The side panel of the notifications, and the icons of the wiki bar
ipcMain.handle('show-notifications', (event, tab) => openNotifications(tab === 'message' ? 'message' : 'alert'));
ipcMain.handle('hide-notifications', () => closeNotifications());
ipcMain.handle('notifications-state', () => notifications.getStatus());
ipcMain.handle('panel-state', () => panelState());
ipcMain.handle('notifications-check', () => notifications.checkNow().then(() => notifications.getStatus()));
ipcMain.handle('notifications-mark-all-read', (event, section) => notifications.markAllRead(section === 'message' || section === 'alert' ? section : null));
// Open a notification in the system browser (only pages of the site; see
// notifications.toItem) and mark it read
ipcMain.handle('notifications-open', async (event, id) => {
  const item = notifications.find(id);
  if (!item) {
    return false;
  }
  notifications.markRead([item.id]);
  await shell.openExternal(item.url);
  return true;
});

ipcMain.handle('download-servers', () => operations.download());

ipcMain.handle('install-mediawiki', (event, config) => operations.install(config));

ipcMain.handle('start-servers', () => operations.start());

ipcMain.handle('stop-servers', () => operations.stop());

ipcMain.handle('restart-servers', () => operations.restart());

ipcMain.handle('upgrade-mediawiki', () => operations.upgrade());

ipcMain.handle('retry-settings-update', () => operations.retrySettings());

// Live feedback on the administrator's name and password, by the same rules
// the installation applies
ipcMain.handle('check-admin-credentials', (event, credentials) => serverManager.checkAdminCredentials(credentials));

// The bar above the wiki
ipcMain.handle('wiki-navigate', (event, where) => {
  const commands = {
    home: menuActions.wikiHome,
    back: menuActions.wikiBack,
    forward: menuActions.wikiForward,
    reload: menuActions.wikiReload,
    external: menuActions.wikiOpenExternal
  };
  if (Object.prototype.hasOwnProperty.call(commands, where)) {
    commands[where]();
  }
  wikiView.focus();
  return wikiView.describe();
});
