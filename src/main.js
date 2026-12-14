const electron = require('electron');
const { app, BrowserWindow, Menu, ipcMain, net, shell, dialog } = electron;
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const serverManager = require('./server-manager');
const { APP_NAME, buildMenuTemplate } = require('./menu');
const { WikiView, WIKI_BAR_HEIGHT } = require('./wiki-view');
const wikiSettings = require('./wiki-settings');
const { NotificationsPanel } = require('./notifications-panel');
const { OverlayView, belowBarBounds, isRightToLeft } = require('./overlay-view');
const syncPackages = require('./sync/packages');
const syncBackground = require('./sync/background');
const siteApi = require('./sync/remote-api');
const account = require('./sync/account');
const notifications = require('./sync/notifications');
const outbox = require('./sync/outbox');
const site = require('./sync/site');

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
// The screen of the local edits waiting to be uploaded: whether it is open,
// whether an upload it started runs, and how the last one went
// ({ "<title>": result }, see outbox.upload; error: why it did not start),
// and the scan that runs as it opens, until it ends (opening; see openOutbox)
const outboxScreen = { open: false, opening: null, uploading: false, resolving: null, results: null, error: null };
// Whether the servers were running at the last update, to notice a crash
let serversWereRunning = false;

// The panel of alerts and messages, laid over the window (and the wiki).
// The window is mirrored when Chromium's interface language is written right
// to left (it runs in Hebrew: see the 'lang' switch below).
const notificationsPanel = new NotificationsPanel({
  mirrored: () => isRightToLeft(app.isReady() ? app.getLocale() : 'he'),
  top: () => (wikiView.isShown() ? WIKI_BAR_HEIGHT : 0)
});

// The screen of the local edits, laid over the whole window below the bar:
// a diff needs the width
// It shows what comes from the wiki (titles, texts, and the structure of its
// diff): its page gets no Node.js, only the channels its preload passes on.
const outboxView = new OverlayView({
  page: 'outbox.html',
  bounds: belowBarBounds,
  mirrored: () => isRightToLeft(app.isReady() ? app.getLocale() : 'he'),
  top: () => (wikiView.isShown() ? WIKI_BAR_HEIGHT : 0),
  webPreferences: {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    preload: path.join(__dirname, 'outbox-preload.js')
  }
});

const wikiView = new WikiView({
  onChange: () => {
    updateWindowTitle();
    sendToPage('wiki-changed', wikiInfo());
  },
  onNavigate: url => resolutionNavigated(url),
  onRedirect: event => wikiRedirected(event),
  askToLeave: () => askToLeaveWikiPage()
});

// The wiki's page asks before it is left (an edit page with changes not
// saved): asked as a browser would, over the window. True: leave.
function askToLeaveWikiPage() {
  const options = {
    type: 'question',
    title: 'יציאה מהדף',
    message: 'לצאת מהדף בלי לשמור?',
    detail: 'השינויים שלא נשמרו בדף הזה יאבדו.',
    buttons: ['לצאת בלי לשמור', 'להישאר בדף'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  };
  const answer = mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBoxSync(mainWindow, options) : dialog.showMessageBoxSync(options);
  return answer === 0;
}

// A conflict being resolved in the wiki's own edit page (see
// resolveFromScreen): { title, localRev (of the conflict), againstCurrent,
// siteCopy, seenForm, nonce (the one-time code of its form, until used),
// saved (the wiki's redirect after a save of its form came, with the code),
// upload (saved with the button that also uploads), savedRev (the revision
// that save made, as the redirect said; null for none), savedKind (the kind
// of the form saved from, as the redirect said: wikiSettings.RESOLVE_MERGE,
// RESOLVE_REPLACE in place of MediaWiki's conflict screen, RESOLVE_COLUMNS on
// TwoColConflict's, RESOLVE_OVERWRITE; null when it named none) }, or null
let resolving = null;

// What the bar says while a conflict is resolved. The edit page itself says
// what to do and what each of its two save buttons does (HamichlolSettings.php,
// wikiSettings.RESOLVE_TEXTS): its first answer is already the conflict screen,
// the merge held back, or (overwrite) the changes. Planner's decision after the
// owner's wet test, 14 December 2026, awaiting the owner's confirmation. Where
// MediaWiki's own conflict screen would come, the first answer is the user's
// text against the site's, saved over it (the owner's decision of the same
// day): the bar says the same, since it says nothing of merging and the page
// says what saving does; the app learns of it only from the save (savedKind).
const RESOLVE_NOTICE = 'פתרון התנגשות בוויקי המקומי. מה לעשות, ומה עושה כל אחד משני כפתורי השמירה, כתוב בראש הדף';
// When the site's text was put on top of the page for the resolution (the
// site's revision is older than the edit): what the page shows until it is saved
const RESOLVE_NOTICE_SITE_COPY = 'הדף מציג כרגע את הגרסה שבאתר; העריכה שלך שמורה';
// No local revision the edit was made on is known: saving replaces the site's text
const RESOLVE_NOTICE_UNKNOWN = 'לא ידוע על איזו גרסה נעשתה העריכה, ולכן שמירה תחליף את הטקסט שבאתר בטקסט שבטופס. פרטים בראש הדף';

// What the bar shows of the wiki: the page, and the guidance while a conflict
// is resolved (notice), with the title of the page resolved (noticePage). The
// bar puts the guidance first, so that a long title never pushes it out.
function wikiInfo() {
  const info = wikiView.describe();
  if (!resolving) {
    return info;
  }
  const guidance = resolving.againstCurrent ? RESOLVE_NOTICE_UNKNOWN : RESOLVE_NOTICE;
  return { ...info, notice: `${guidance}${resolving.siteCopy ? `. ${RESOLVE_NOTICE_SITE_COPY}` : ''}`, noticePage: resolving.title };
}

// Whether `url` is the edit page (as a submitted form) of `title`
function isEditFormOf(url, title) {
  try {
    const { searchParams } = new URL(url);
    return searchParams.get('action') === 'submit' && String(searchParams.get('title') || '').replace(/_/g, ' ') === title;
  } catch (error) {
    return false;
  }
}

// The resolution ends when the wiki leaves the edit page: saved (MediaWiki
// redirects to the page), or left without saving. A navigation before the
// form was seen is the load of the first post itself (see resolveFromScreen).
// A scan then finds what became of the edit (afterResolution).
function resolutionNavigated(url) {
  if (!resolving) {
    return;
  }
  if (isEditFormOf(url, resolving.title)) {
    resolving.seenForm = true;
    return;
  }
  if (resolving.seenForm) {
    endResolution();
  }
}

// A redirect of the wiki view. MediaWiki's redirect after a save of the
// resolution's form carries its one-time code, the revision the save made and
// the kind of the form (wikiSettings.RESOLVE_UPLOADED_PARAM after "save and
// upload", RESOLVE_SAVED_PARAM after "save", which uploads nothing). Such an address is
// never followed: the page is loaded without it, so the code stays out of
// the history and the address. The code counts once, only while that title
// is resolved, only from its edit page, and only if it is the one sent with
// its form, posted to its edit page; whether the edit is uploaded is then up
// to the scan (afterResolution). Saved, while a resolution of that title is in
// progress, from its edit page with a code that does not count (an old form,
// opened again with "back"), the screen says nothing went up. With no
// resolution in progress the parameter is taken out and nothing is said: a
// page's script could otherwise open the screen (and take the focus) at will,
// with a parameter MediaWiki was made to append (the review of 7e7bcb2).
function wikiRedirected(event) {
  // A frame's redirect is the frame's own
  if (event.isMainFrame === false) {
    return;
  }
  let target;
  try {
    target = new URL(event.url);
  } catch (error) {
    return;
  }
  const params = [wikiSettings.RESOLVE_UPLOADED_PARAM, wikiSettings.RESOLVE_SAVED_PARAM].filter(param => target.searchParams.has(param));
  if (params.length === 0) {
    return;
  }
  // Both at once is no address the hooks make: neither counts
  const param = params.length === 1 ? params[0] : null;
  const found = param && wikiSettings.RESOLVE_UPLOADED_PATTERN.exec(target.searchParams.get(param) || '');
  params.forEach(name => target.searchParams.delete(name));
  event.preventDefault();
  // The request MediaWiki redirected: a form posted to the edit page (not
  // what the view shows, which a page can change within itself)
  const from = wikiView.startedUrl || '';
  if (found && resolving && resolving.nonce && found[1] === resolving.nonce && isEditFormOf(from, resolving.title)) {
    resolving.nonce = null;
    resolving.saved = true;
    resolving.upload = param === wikiSettings.RESOLVE_UPLOADED_PARAM;
    resolving.savedRev = found[2] ? Number(found[2]) : null;
    resolving.savedKind = found[3] || null;
  } else if (param === wikiSettings.RESOLVE_UPLOADED_PARAM && found && resolving && isEditFormOf(from, resolving.title)) {
    showNotUploaded('הטופס שממנו נשמר אינו של פתרון ההתנגשות שמתבצע עכשיו (למשל טופס ישן שנפתח שוב בכפתור "הקודם")');
  }
  wikiView.load(target.href);
}

// Saved with "save and upload", and not uploaded: the screen says why
const NOT_UPLOADED = 'נשמר בוויקי המקומי, לא הועלה';
function showNotUploaded(reason) {
  outboxScreen.results = null;
  outboxScreen.error = `${NOT_UPLOADED}: ${reason}`;
  openOutbox();
  sendOutbox();
}

function endResolution() {
  if (!resolving) {
    return;
  }
  const ended = resolving;
  resolving = null;
  sendToPage('wiki-changed', wikiInfo());
  afterResolution(ended).catch(error => console.error('Looking for local edits failed:', error.message));
}

// What the scan after a resolution found: saved (the conflict became an edit
// waiting to be uploaded, at a new revision of the page) or not (left without
// saving: nothing changes). Saved, the screen of the edits waiting to be
// uploaded opens again, the edit chosen (as every edit that can be uploaded);
// saved with "save and upload", the app asks first, with the question of an
// upload from the screen (and that the site's text is replaced, after an
// overwrite), and the screen shows how it went; declined, the edit stays
// waiting on the screen. Planner's decision after the owner's wet test and
// the owner's decision, 14 December 2026; the question since the planner's
// decision of the same day, after the review of 7e7bcb2: this path must be
// no weaker than the screen's, and the question is the app's own window,
// out of the reach of the wiki's pages and their scripts.
//
// What goes up is the revision that save made (savedRev), never another one:
// when the edit of the title is not at it (edited again, still a conflict),
// nothing goes up and the screen says why. "Save and upload" never ends with
// nothing said.
async function afterResolution(ended) {
  let entry;
  try {
    // Kept before the scan too, should the scan fail: the record goes with
    // the scan that finds the edit at another revision
    if (ended.saved && ended.savedRev) {
      await rememberResolution(ended, ended.savedRev);
    }
    await outbox.scan();
    entry = outbox.getStatus().entries.find(item => item.title === ended.title);
    if (entry && entry.uploadable && entry.localRev !== ended.localRev) {
      await rememberResolution(ended, entry.localRev);
      entry = outbox.getStatus().entries.find(item => item.title === ended.title);
    }
  } catch (error) {
    console.error('Looking for local edits failed:', error.message);
    if (ended.upload) {
      showNotUploaded(`החיפוש של העריכות המקומיות נכשל (${error.message})`);
    }
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed() || !getStatus().running) {
    return;
  }
  if (!ended.upload) {
    if (entry && entry.uploadable && entry.localRev !== ended.localRev) {
      openOutbox();
    }
    return;
  }
  if (!ended.savedRev) {
    showNotUploaded('השמירה לא יצרה גרסה חדשה של הדף');
    return;
  }
  if (!entry) {
    showNotUploaded('אין בדף הזה עריכה מקומית שממתינה להעלאה');
    return;
  }
  if (!entry.uploadable) {
    showNotUploaded('העריכה עדיין בהתנגשות');
    return;
  }
  if (entry.localRev !== ended.savedRev) {
    showNotUploaded('הגרסה האחרונה של הדף אינה הגרסה שנשמרה בטופס: הדף נערך שוב מאז');
    return;
  }
  // Taken before the screen opens: its opening imports nothing meanwhile.
  // The question names what the resolution's kind adds (rememberResolution)
  const started = uploadFromScreen([{ title: entry.title, localRev: ended.savedRev }]);
  openOutbox();
  const outcome = await started;
  // Declined: the edit waits on the screen, chosen
  if (!outcome.success && !outcome.cancelled) {
    showNotUploaded(outcome.error);
  }
}

// Saved in resolving a conflict, the edit became one waiting to be uploaded
// (at the new local revision `localRev`): what kind of form it was saved from is
// kept with it (outbox.recordResolution: the strongest kind, until the edit
// is uploaded), for the question before its upload,
// whenever that comes (right after "save and upload", or from the screen, also
// after a restart). The site's text replaced, after an overwrite (decided
// before the form was posted) or a save from the form shown in place of
// MediaWiki's conflict screen (the owner's decision, 14 December 2026); the
// rows not chosen, after TwoColConflict's screen; nothing, after a merge.
// The kind is the wiki's hooks' word, in a redirect that counts only with the
// resolution's one-time code, for the revision that save made; anything else
// (an address of earlier hooks, which names no kind; no redirect that counted;
// the edit at another revision than the save made) is a kind not known, which
// the question takes for an overwrite. Review of d4bfadd, 14 December 2026.
function rememberResolution(ended, localRev) {
  let kind = 'unknown';
  if (ended.againstCurrent) {
    kind = wikiSettings.RESOLVE_OVERWRITE;
  } else if (ended.saved && ended.savedRev === localRev && ended.savedKind) {
    kind = ended.savedKind;
  }
  return outbox.recordResolution(ended.title, kind);
}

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
// Files of a re-import from the site that an app stopped half-way left
syncPackages.removeLeftoverFiles(getPaths().dataPath);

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
    if (outboxView.window === window) {
      outboxView.hide();
      outboxScreen.open = false;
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
  // (the screen of the edits is updated with every state update)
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
    resolving = null;
  }
  // The screen of the local edits goes with the wiki: over the app page it
  // would hide the buttons that start the servers again
  if (outboxScreen.open && !status.running) {
    outboxScreen.open = false;
    outboxView.hide();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.focus();
    }
  }
  // Kept above the wiki, and below the bar while the wiki is shown
  if (panel.open && notificationsPanel.isShown() && mainWindow && !mainWindow.isDestroyed()) {
    notificationsPanel.show(mainWindow);
  }
  if (outboxScreen.open && outboxView.isShown() && mainWindow && !mainWindow.isDestroyed()) {
    outboxView.show(mainWindow);
  }
  updateWindowTitle();
  updateMenu(status);
  sendToPage('state-changed', currentState());
  sendOutbox();
}

function updateWindowTitle() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  const { title } = wikiView.describe();
  mainWindow.setTitle(title ? `${title} – ${APP_NAME}` : APP_NAME);
}

// The web page the view commands act on: the screen of the local edits while
// it is open (it covers the wiki), else the wiki while it is shown
function targetContents() {
  if (outboxScreen.open && outboxView.webContents && !outboxView.webContents.isDestroyed()) {
    return outboxView.webContents;
  }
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

// Start the servers; then, without waiting, look for a newer PHP release and
// for missing downloaded extensions (TwoColConflict), both used from the next
// start, and for local edits waiting to be uploaded (made while the app last ran)
async function startServers() {
  const result = await serverManager.startServers();
  serverManager.updatePhp().catch(error => console.error('PHP update check failed:', error.message));
  serverManager.updateDownloadedExtensions().catch(error => console.error('Extension download failed:', error.message));
  outbox.scan().catch(error => console.error('Looking for local edits failed:', error.message));
  retryRefreshes();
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
  // One of the two at a time
  closeOutbox({ refocus: false });
  const { unreadBySection } = notifications.getStatus();
  panel.tab = tab || (unreadBySection.alert === 0 && unreadBySection.message > 0 ? 'message' : panel.open ? panel.tab : 'alert');
  panel.open = true;
  notificationsPanel.show(mainWindow);
  notificationsPanel.focus();
  syncState();
  sendNotifications();
}

function closeNotifications({ refocus = true } = {}) {
  if (!panel.open) {
    return;
  }
  panel.open = false;
  notificationsPanel.hide();
  if (refocus) {
    focusUnderneath();
  }
  syncState();
}

// The keyboard back to what an overlay lay over
function focusUnderneath() {
  if (wikiView.isShown()) {
    wikiView.focus();
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.focus();
  }
}

// ---------------------------------------------------------------------------
// The screen of the local edits waiting to be uploaded (renderer/outbox.html)
// ---------------------------------------------------------------------------

// Everything the screen draws: the edits (see outbox.getStatus), why nothing
// can be uploaded now (blocked: { message, login }), the account, and the
// upload in progress or the last one
function outboxScreenState() {
  let status;
  try {
    status = outbox.getStatus();
  } catch (error) {
    status = { restricted: true, pending: 0, conflicts: 0, entries: [], busy: null, problem: error.message };
  }
  const servers = getStatus();
  const user = account.getStatus();
  let blocked = null;
  if (servers.devMode) {
    blocked = { message: 'במצב פיתוח האפליקציה אינה מעלה עריכות לאתר' };
  } else if (servers.syncBlocked) {
    blocked = { message: servers.syncBlocked.message };
  } else if (!servers.running) {
    blocked = { message: 'השרתים אינם פועלים. יש להפעיל אותם כדי לראות את העריכות ולהעלות אותן' };
  } else if (!user.loggedIn) {
    blocked = { message: 'כדי להעלות עריכות יש להתחבר לאתר', login: Boolean(user.available) && !user.loggingIn };
  }
  return {
    status,
    blocked,
    username: user.loggedIn ? user.username : null,
    allowedTitles: outbox.UPLOAD_ALLOWED_TITLES,
    uploading: outboxScreen.uploading,
    refreshing: status.refreshing,
    resolving: outboxScreen.resolving,
    // The list may be older than the local wiki until the scan that runs as
    // the screen opens ends: the screen chooses nothing for good until then
    opening: Boolean(outboxScreen.opening),
    results: outboxScreen.results,
    error: outboxScreen.error
  };
}

function sendOutbox() {
  const contents = outboxView.webContents;
  if (outboxScreen.open && contents && !contents.isDestroyed()) {
    contents.send('outbox-state', outboxScreenState());
  }
}

// Open the screen over the main window (closing the notifications panel), and
// look for the edits again. Only while the wiki runs (see syncState).
function openOutbox() {
  if (!mainWindow || mainWindow.isDestroyed() || !getStatus().running) {
    return;
  }
  closeNotifications({ refocus: false });
  const opening = Symbol('opening');
  outboxScreen.open = true;
  outboxScreen.opening = opening;
  outboxView.show(mainWindow);
  outboxView.focus();
  syncState();
  sendOutbox();
  outbox.scan()
    .catch(error => console.error('Looking for local edits failed:', error.message))
    .then(() => {
      // Not when the screen was opened again meanwhile: its own scan ends it
      if (outboxScreen.opening === opening) {
        outboxScreen.opening = null;
        sendOutbox();
      }
    });
  retryRefreshes();
}

// The pages of merged uploads whose import from the site did not happen:
// tried again when the screen opens and once after the servers start, while
// logged in (never in a loop)
function retryRefreshes() {
  if (!account.getStatus().loggedIn || outboxScreen.uploading) {
    return;
  }
  let pending = [];
  try {
    pending = outbox.getStatus().refreshes.filter(record => record.status === 'pending');
  } catch (error) {
    return;
  }
  if (pending.length > 0 && !outbox.getStatus().refreshing) {
    outbox.retryRefreshes().catch(error => console.error('Importing pages of merged uploads again failed:', error.message));
  }
}

function closeOutbox({ refocus = true } = {}) {
  if (!outboxScreen.open) {
    return;
  }
  outboxScreen.open = false;
  outboxView.hide();
  if (refocus) {
    focusUnderneath();
  }
  syncState();
}

// The title of an edit in the list, from the screen: anything else is refused
function entryTitle(value) {
  if (typeof value !== 'string' || value.length > 1000) {
    return null;
  }
  const entry = outbox.getStatus().entries.find(item => item.title === value);
  return entry ? entry.title : null;
}

function invalidTitle() {
  return { success: false, error: 'אין בדף הזה עריכה מקומית שממתינה להעלאה' };
}

// Resolve the conflict of an edit in the local wiki's own edit page, as the
// user asks (decided 8 December 2026): the site's current revision is brought
// here (outbox.prepareResolution), then the screen closes and the wiki shows
// the edit page of the title, sent as a form (wikiSettings.resolveFormFields).
// Since 14 December 2026 (the planner's decision after the owner's wet test)
// the first post of a merge is a save attempt, with the user's edit token,
// had here through the wiki view's own session: its answer is MediaWiki's
// conflict screen, or the merge held back with a message (nothing is saved
// before the user saw it). The overwrite case shows the changes, as before.
// Tried against a real local MediaWiki 1.46.2.
async function resolveFromScreen(value) {
  const title = entryTitle(value);
  if (!title) {
    return invalidTitle();
  }
  const entry = outbox.getStatus().entries.find(item => item.title === title);
  if (!entry.resolvable) {
    return { success: false, error: 'את ההתנגשות הזו אי אפשר לפתור בטופס העריכה המקומי' };
  }
  if (outboxScreen.uploading || outboxScreen.resolving || outbox.getStatus().refreshing) {
    return { success: false, error: 'העלאה או ייבוא אחרים עדיין מתבצעים' };
  }
  outboxScreen.resolving = title;
  sendOutbox();
  let prepared;
  try {
    prepared = await outbox.prepareResolution(title);
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    outboxScreen.resolving = null;
    sendOutbox();
  }
  // Nothing to resolve (the edit's text is the site's, or it was made on the
  // site's text): no form, and the screen says so
  if (prepared.settled) {
    return { success: true, settled: prepared.settled, message: prepared.message };
  }
  if (!wikiView.isShown()) {
    return { success: false, error: 'הוויקי אינו מוצג' };
  }
  const now = outbox.getStatus().entries.find(item => item.title === title);
  // The user's edit token, as the edit page would have it, and whether the
  // hooks that hold a merge back are there (the user may have switched the
  // app's settings off): without them the first post shows the changes, as
  // an overwrite does. Without a token the form comes back unsaved
  // (MediaWiki's session_fail_preview), with a token
  let state = { token: null, hooks: false };
  if (!prepared.againstCurrent) {
    try {
      state = await wikiView.resolveState(wikiSettings.RESOLVE_HOOKS_FLAG, wikiSettings.RESOLVE_HOOKS_VERSION);
    } catch (error) {
      console.error('Could not ask the local wiki for an edit token:', error.message);
    }
    if (!state.hooks) {
      console.error('The hooks of a resolution are not loaded in the local wiki: its form shows the changes first');
    }
  }
  // The resolution whose form is shown, if any: it goes on if this one's
  // form does not open (its page would not be left, say)
  const previous = resolving;
  const goOnWithPrevious = () => {
    resolving = previous && wikiView.webContents && isEditFormOf(wikiView.webContents.getURL(), previous.title) ? previous : null;
    sendToPage('wiki-changed', wikiInfo());
  };
  // No page of the wiki alive in the view when the form is posted: an empty
  // page first (the review of 7e7bcb2). Leaving the previous form for it ends
  // nothing to look at: this resolution takes its place.
  resolving = null;
  try {
    await wikiView.blank();
  } catch (error) {
    goOnWithPrevious();
    if (error.code === 'ERR_ABORTED') {
      return { success: false, error: 'טופס העריכה לא נפתח: הדף שמוצג בוויקי נשאר פתוח' };
    }
    return { success: false, error: `לא הצלחתי לפתוח את טופס העריכה: ${error.message}` };
  }
  closeOutbox({ refocus: false });
  const current = {
    title,
    localRev: now ? now.localRev : entry.localRev,
    againstCurrent: prepared.againstCurrent,
    siteCopy: Boolean(prepared.siteCopy),
    seenForm: false,
    nonce: crypto.randomBytes(16).toString('hex'),
    saved: false,
    upload: false,
    savedRev: null,
    savedKind: null
  };
  resolving = current;
  sendToPage('wiki-changed', wikiInfo());
  try {
    await wikiView.openEditForm(title, wikiSettings.resolveFormFields({
      text: prepared.text,
      summary: prepared.summary,
      editRevId: prepared.editRevId,
      againstCurrent: prepared.againstCurrent,
      token: state.token,
      saveFirst: state.hooks,
      nonce: current.nonce
    }));
  } catch (error) {
    if (resolving === current) {
      resolving = previous && wikiView.webContents && isEditFormOf(wikiView.webContents.getURL(), previous.title) ? previous : null;
      sendToPage('wiki-changed', wikiInfo());
    }
    // Not left (the user stayed on a page with changes not saved), or another
    // load took its place
    if (error.code === 'ERR_ABORTED') {
      return { success: false, error: 'טופס העריכה לא נפתח: הדף שמוצג בוויקי נשאר פתוח' };
    }
    return { success: false, error: `לא הצלחתי לפתוח את טופס העריכה: ${error.message}` };
  }
  // The answer to the first post was not the edit page (a save went through,
  // and MediaWiki redirected to the page): the resolution ends there
  if (resolving === current && !current.seenForm) {
    if (wikiView.webContents && isEditFormOf(wikiView.webContents.getURL(), title)) {
      current.seenForm = true;
    } else {
      endResolution();
    }
  }
  wikiView.focus();
  return { success: true };
}

// Upload the edits the user chose, after asking: `chosen` is
// [{ title, localRev }], the revisions the screen showed. Only edits that can
// be uploaded, and may be, are taken (never a conflict), and only at the
// revision chosen: the page may have been edited again since. The question
// names, of each, what the kind of form it was saved from in resolving its
// conflict adds (entry.resolvedKind: see rememberResolution).
async function uploadFromScreen(chosen) {
  if (!Array.isArray(chosen) || chosen.length === 0 || chosen.length > 500) {
    return { success: false, error: 'לא נבחרו עריכות להעלאה' };
  }
  const entries = outbox.getStatus().entries;
  const items = [];
  for (const item of chosen) {
    const { title, localRev } = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    const entry = typeof title === 'string' && Number.isInteger(localRev) ? entries.find(candidate => candidate.title === title) : null;
    if (!entry || !entry.uploadable || !entry.allowed) {
      return { success: false, error: entry ? `אי אפשר להעלות את העריכה בדף ${entry.title}` : 'אין בדף הזה עריכה מקומית שממתינה להעלאה' };
    }
    if (entry.localRev !== localRev) {
      return { success: false, error: `העריכה בדף ${entry.title} השתנתה מאז שנבחרה. יש לעיין בה שוב` };
    }
    if (!items.some(other => other.title === title)) {
      items.push({ title, localRev, added: UPLOAD_ADDED[entry.resolvedKind] || null });
    }
  }
  return startUpload(items);
}

// Upload `items` ([{ title, localRev }], checked as above), after asking.
// Refused while another upload or an import runs, or while logged out. The
// question is asked with the upload taken: a second request meanwhile is
// refused, not asked again.
function startUpload(items) {
  if (outboxScreen.uploading) {
    return Promise.resolve({ success: false, error: 'העלאה אחרת עדיין מתבצעת' });
  }
  if (outbox.getStatus().refreshing) {
    return Promise.resolve({ success: false, error: 'דפים מיובאים עכשיו מהאתר. אפשר להעלות כשהייבוא יסתיים' });
  }
  const { username, loggedIn } = account.getStatus();
  if (!loggedIn) {
    return Promise.resolve({ success: false, error: 'יש להתחבר לאתר לפני העלאת עריכות' });
  }
  outboxScreen.uploading = true;
  sendOutbox();
  return confirmAndUpload(items, username)
    .finally(() => {
      outboxScreen.uploading = false;
      sendOutbox();
    });
}

// What the question adds after an overwrite: the site's text goes
const UPLOAD_OVERWRITES = 'הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו.';
// After TwoColConflict's screen: the text goes up as saved there
const UPLOAD_COLUMNS = 'הטקסט יעלה כפי שנשמר: שורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר.';
// The same, of some of the edits of one upload, before their titles
const UPLOAD_OVERWRITES_SOME = 'בדפים האלה הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו:';
const UPLOAD_COLUMNS_SOME = 'בדפים האלה הטקסט יעלה כפי שנשמר, ושורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר:';
// By the kind of form a resolution was saved from (outbox.RESOLVED_KINDS); a
// kind not known as an overwrite
const UPLOAD_ADDED = {
  [wikiSettings.RESOLVE_OVERWRITE]: UPLOAD_OVERWRITES,
  [wikiSettings.RESOLVE_REPLACE]: UPLOAD_OVERWRITES,
  unknown: UPLOAD_OVERWRITES,
  [wikiSettings.RESOLVE_COLUMNS]: UPLOAD_COLUMNS
};
const UPLOAD_SOME = { [UPLOAD_OVERWRITES]: UPLOAD_OVERWRITES_SOME, [UPLOAD_COLUMNS]: UPLOAD_COLUMNS_SOME };

// The question's detail. When every edit adds the same (one edit, always), it
// is said once, after the general sentence; otherwise each is said of the
// titles it is about, after the list of all.
function uploadDetail(items, username) {
  const titles = items.map(item => item.title);
  const general = `העריכות יעלו לאתר בשם המשתמש ${username}, ויופיעו בו מיד.`;
  const added = [...new Set(items.map(item => item.added || null))];
  if (added.length === 1) {
    return `${general}${added[0] ? ` ${added[0]}` : ''}\n\n${titles.join('\n')}`;
  }
  const groups = [UPLOAD_OVERWRITES, UPLOAD_COLUMNS]
    .filter(sentence => added.includes(sentence))
    .map(sentence => `${UPLOAD_SOME[sentence]}\n${items.filter(item => item.added === sentence).map(item => item.title).join('\n')}`);
  return `${general}\n\n${titles.join('\n')}\n\n${groups.join('\n\n')}`;
}

async function confirmAndUpload(items, username) {
  const titles = items.map(item => item.title);
  const { response } = await showMessage({
    type: 'question',
    title: 'העלאה לאתר המכלול',
    message: titles.length === 1 ? 'להעלות עריכה אחת לאתר המכלול?' : `להעלות ${titles.length} עריכות לאתר המכלול?`,
    detail: uploadDetail(items, username),
    buttons: ['העלה', 'ביטול'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }) || {};
  if (response !== 0) {
    return { success: false, cancelled: true };
  }
  return uploadNow(items.map(({ title, localRev }) => ({ title, localRev })));
}

async function uploadNow(items) {
  outboxScreen.results = {};
  outboxScreen.error = null;
  sendOutbox();
  try {
    const results = await outbox.upload(items, {
      onProgress: result => {
        outboxScreen.results = { ...outboxScreen.results, [result.title]: result };
        sendOutbox();
      }
    });
    return { success: true, results };
  } catch (error) {
    outboxScreen.error = error.message;
    return { success: false, error: error.message };
  }
}

// A merged upload of the screen's list (outbox.getStatus().refreshes): the
// record of `value`, anything else is refused
function refreshRecord(value) {
  if (typeof value !== 'string' || value.length > 1000) {
    return null;
  }
  return outbox.getStatus().refreshes.find(record => record.title === value) || null;
}

// Import again from the site the page of a merged upload whose import did not
// happen, as the user asks; the last upload's result of the title (if any)
// follows
async function refreshFromScreen(value) {
  const record = refreshRecord(value);
  if (!record || record.status !== 'pending') {
    return { success: false, error: 'אין צורך לייבא את הדף הזה מחדש' };
  }
  if (outboxScreen.uploading || outbox.getStatus().refreshing) {
    return { success: false, error: 'העלאה או ייבוא אחרים עדיין מתבצעים' };
  }
  const { title } = record;
  try {
    const [outcome] = await outbox.refreshPages([title]);
    const done = outcome && outcome.status === 'done';
    if (outboxScreen.results && outboxScreen.results[title]) {
      outboxScreen.results = {
        ...outboxScreen.results,
        [title]: { ...outboxScreen.results[title], refreshed: done, refreshStatus: outcome ? outcome.status : 'pending', refreshError: done ? null : (outcome && outcome.error) }
      };
    }
    sendOutbox();
    return done ? { success: true } : { success: false, status: outcome ? outcome.status : 'pending', error: (outcome && outcome.error) || 'הדף לא יובא' };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// Give up on an edit, after asking: it is not uploaded; nothing changes in
// the local wiki
async function discardFromScreen(value) {
  const title = entryTitle(value);
  if (!title) {
    return invalidTitle();
  }
  const { response } = await showMessage({
    type: 'warning',
    title: 'ויתור על עריכה',
    message: `לוותר על העריכה בדף "${title}"?`,
    detail: 'העריכה לא תועלה לאתר, והיא תרד מרשימת העריכות הממתינות. בוויקי המקומי שום דבר לא משתנה: העריכה נשארת בהיסטוריה של הדף. ' +
      'עריכה נוספת של הדף תופיע ברשימה מחדש, וכוללת גם את השינויים של העריכה הזו.',
    buttons: ['ותר על העריכה', 'ביטול'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }) || {};
  if (response !== 0) {
    return { success: false, cancelled: true };
  }
  try {
    await outbox.discard(title);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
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

function onWiki(command) {
  closeOutbox({ refocus: false });
  return command();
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
  showOutbox: () => (outboxScreen.open ? closeOutbox() : openOutbox()),
  quit: () => app.quit(),
  // The wiki's own commands: the screen of the local edits, which covers the
  // wiki, closes first, so they never act on a page the user cannot see
  wikiHome: () => onWiki(() => wikiView.goHome()),
  wikiBack: () => onWiki(() => wikiView.goBack()),
  wikiForward: () => onWiki(() => wikiView.goForward()),
  wikiReload: () => onWiki(() => wikiView.reload()),
  wikiOpenExternal: () => onWiki(() => wikiView.openInBrowser()),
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

// Channels only some pages of the app may use: `handler` runs only for a
// request from one of the web contents `senders()` gives; any other is refused
function handleFrom(senders, channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    const sender = event && event.sender;
    if (!sender || !senders().includes(sender)) {
      throw new Error(`${channel}: not available to this page`);
    }
    return handler(event, ...args);
  });
}
// The app's own page and the notifications panel
const appPages = () => [mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null, notificationsPanel.webContents].filter(Boolean);
// The screen of the local edits alone
const outboxPage = () => [outboxView.webContents].filter(Boolean);

// The side panel of the notifications, and the icons of the wiki bar
handleFrom(appPages, 'show-notifications', (event, tab) => openNotifications(tab === 'message' ? 'message' : 'alert'));
handleFrom(appPages, 'hide-notifications', () => closeNotifications());
handleFrom(appPages, 'notifications-state', () => notifications.getStatus());
handleFrom(appPages, 'panel-state', () => panelState());
handleFrom(appPages, 'notifications-check', () => notifications.checkNow().then(() => notifications.getStatus()));
handleFrom(appPages, 'notifications-mark-all-read', (event, section) => notifications.markAllRead(section === 'message' || section === 'alert' ? section : null));
// Open a notification in the system browser (only pages of the site; see
// notifications.toItem) and mark it read
handleFrom(appPages, 'notifications-open', async (event, id) => {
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
  // Not under the screen of the local edits (the commands close it)
  if (!outboxScreen.open) {
    wikiView.focus();
  }
  return wikiInfo();
});

// The screen of the local edits waiting to be uploaded (opened from the menu).
// Only its page may use these; titles from it must be the titles of edits in
// the list. The channels without arguments ignore any they are given.
handleFrom(outboxPage, 'hide-outbox', () => closeOutbox());
handleFrom(outboxPage, 'outbox-state', () => outboxScreenState());
handleFrom(outboxPage, 'outbox-scan', () => outbox.scan().then(() => ({ success: true }), error => ({ success: false, error: error.message })));
handleFrom(outboxPage, 'outbox-describe', async (event, value) => {
  const title = entryTitle(value);
  if (!title) {
    return invalidTitle();
  }
  try {
    return { success: true, ...(await outbox.describeEdit(title)) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});
handleFrom(outboxPage, 'outbox-upload', (event, chosen) => uploadFromScreen(chosen));
handleFrom(outboxPage, 'outbox-discard', (event, title) => discardFromScreen(title));
handleFrom(outboxPage, 'outbox-resolve', (event, title) => resolveFromScreen(title));
handleFrom(outboxPage, 'outbox-refresh', (event, title) => refreshFromScreen(title));
handleFrom(outboxPage, 'outbox-refresh-diff', async (event, value) => {
  const record = refreshRecord(value);
  if (!record || record.status !== 'done') {
    return { success: false, error: 'אין לדף הזה גרסה מהאתר להשוות אליה' };
  }
  try {
    return { success: true, ...(await outbox.describeRefresh(record.title)) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});
handleFrom(outboxPage, 'outbox-refresh-dismiss', (event, value) => {
  const record = refreshRecord(value);
  if (!record || record.status === 'pending') {
    return { success: false, error: 'אי אפשר להסיר את הדף הזה מהרשימה' };
  }
  outbox.dismissRefresh(record.title);
  return { success: true };
});
// The local text, for the user to merge by hand on the site
handleFrom(outboxPage, 'outbox-copy', async (event, value) => {
  const title = entryTitle(value);
  if (!title) {
    return invalidTitle();
  }
  try {
    electron.clipboard.writeText(await outbox.localText(title));
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});
// The page on the site, in the system browser (only an address of the site)
handleFrom(outboxPage, 'outbox-open-site', async (event, value) => {
  const title = entryTitle(value);
  const url = title ? site.pageUrl(title) : null;
  if (!url || !site.isSiteUrl(url)) {
    return invalidTitle();
  }
  await shell.openExternal(url);
  return { success: true };
});
handleFrom(outboxPage, 'outbox-login', () => loginToSite());
