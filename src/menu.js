// The application menu (Hebrew). Built from the app's state, and rebuilt
// whenever it changes, so items are only enabled when they can be used.
//
// buildMenuTemplate() is pure: it only describes the menu, and every action is
// a function of `actions`, which the main process shares with the buttons of
// the app page.

const APP_NAME = 'המכלול אופליין';

// `state`: { installed, running, busy, wikiShown, upgrade, syncBlocked, devMode, account, notifications, outbox }
//   (upgrade: { from, to } or null; syncBlocked: getStatus().syncBlocked;
//   account: sync/account's getStatus(); notifications: { loggedIn, unread };
//   outbox: { pending, conflicts }, the local edits waiting to be uploaded)
// `actions`: start, stop, restart, upgrade, retrySettings, importFile, login,
//   cancelLogin, logout, showNotifications, showOutbox, quit, wikiHome,
//   wikiBack, wikiForward, wikiReload, wikiOpenExternal, zoomIn, zoomOut,
//   zoomReset, toggleDevTools, about, openDataFolder
function buildMenuTemplate(state, actions, { platform = process.platform } = {}) {
  const busy = Boolean(state.busy);
  const canStart = Boolean(state.installed) && !state.running && !busy;
  const canStop = Boolean(state.running) && !busy;
  const wiki = Boolean(state.wikiShown);
  const upgrade = state.upgrade || null;
  const failedSettingsUpdate = Boolean(state.syncBlocked) && state.syncBlocked.reason === 'settings-update-failed';
  const isMac = platform === 'darwin';

  const template = [];

  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [
        { id: 'about', label: 'אודות', click: () => actions.about() },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'יציאה', accelerator: 'Cmd+Q', click: () => actions.quit() }
      ]
    });
  }

  template.push({
    id: 'servers',
    label: 'שרתים',
    submenu: [
      { id: 'start', label: 'הפעל שרתים', enabled: canStart, click: () => actions.start() },
      { id: 'stop', label: 'עצור שרתים', enabled: canStop, click: () => actions.stop() },
      { id: 'restart', label: 'הפעל מחדש', enabled: canStop, click: () => actions.restart() },
      { type: 'separator' },
      {
        id: 'upgrade',
        label: upgrade ? `שדרג את MediaWiki לגרסה ${upgrade.to}` : 'שדרג את MediaWiki',
        enabled: Boolean(upgrade) && !busy,
        click: () => actions.upgrade()
      },
      // Only after the update of the app's settings failed (not while it is
      // still to be undone: the next start does that)
      ...(failedSettingsUpdate ? [{
        id: 'retrySettings',
        label: 'נסה שוב לעדכן את הגדרות הוויקי',
        enabled: Boolean(state.installed) && !busy,
        click: () => actions.retrySettings()
      }] : []),
      ...(isMac ? [] : [
        { type: 'separator' },
        { id: 'quit', label: 'יציאה', accelerator: 'Ctrl+Q', click: () => actions.quit() }
      ])
    ]
  });

  template.push({
    id: 'wiki',
    label: 'ויקי',
    enabled: wiki,
    submenu: [
      { id: 'wikiHome', label: 'עמוד ראשי', accelerator: 'Alt+Home', enabled: wiki, click: () => actions.wikiHome() },
      { id: 'wikiBack', label: 'אחורה', accelerator: isMac ? 'Cmd+[' : 'Alt+Left', enabled: wiki, click: () => actions.wikiBack() },
      { id: 'wikiForward', label: 'קדימה', accelerator: isMac ? 'Cmd+]' : 'Alt+Right', enabled: wiki, click: () => actions.wikiForward() },
      { id: 'wikiReload', label: 'רענון', accelerator: 'CmdOrCtrl+R', enabled: wiki, click: () => actions.wikiReload() },
      { type: 'separator' },
      { id: 'wikiOpenExternal', label: 'פתח בדפדפן חיצוני', enabled: wiki, click: () => actions.wikiOpenExternal() }
    ]
  });

  // Synchronising with the Hamichlol website; most of it is still to come.
  // Importing needs the running wiki, and is refused while sync is blocked
  // and in dev mode (which has no real wiki to import into).
  const canImport = Boolean(state.running) && !busy && !state.syncBlocked && !state.devMode;
  template.push({
    id: 'sync',
    label: 'סנכרון',
    submenu: [
      accountItem(state.account, actions),
      notificationsItem(state.notifications, actions),
      { type: 'separator' },
      { id: 'importFile', label: 'ייבוא דפים מקובץ ייצוא של האתר...', enabled: canImport, click: () => actions.importFile() },
      outboxItem(state.outbox, Boolean(state.running), actions),
      { type: 'separator' },
      { id: 'syncSite', label: 'סנכרון עם אתר המכלול (בקרוב)', enabled: false },
      { id: 'syncSettings', label: 'הגדרות סנכרון (בקרוב)', enabled: false }
    ]
  });

  // Zoom applies to the wiki while it is shown (see actions.zoomIn and friends)
  template.push({
    id: 'view',
    label: 'תצוגה',
    submenu: [
      { id: 'zoomIn', label: 'הגדל', accelerator: 'CmdOrCtrl+=', click: () => actions.zoomIn() },
      // Second shortcut for the same command, on keyboards with a separate "+" key
      { label: 'הגדל', accelerator: 'CmdOrCtrl+Plus', visible: false, acceleratorWorksWhenHidden: true, click: () => actions.zoomIn() },
      { id: 'zoomOut', label: 'הקטן', accelerator: 'CmdOrCtrl+-', click: () => actions.zoomOut() },
      { id: 'zoomReset', label: 'גודל רגיל', accelerator: 'CmdOrCtrl+0', click: () => actions.zoomReset() },
      { type: 'separator' },
      { id: 'fullScreen', label: 'מסך מלא', role: 'togglefullscreen' },
      { type: 'separator' },
      { id: 'devTools', label: 'כלי פיתוח', accelerator: isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I', click: () => actions.toggleDevTools() }
    ]
  });

  template.push({
    id: 'edit',
    label: 'עריכה',
    submenu: [
      { label: 'בטל', role: 'undo' },
      { label: 'בצע שוב', role: 'redo' },
      { type: 'separator' },
      { label: 'גזור', role: 'cut' },
      { label: 'העתק', role: 'copy' },
      { label: 'הדבק', role: 'paste' },
      { label: 'בחר הכול', role: 'selectAll' }
    ]
  });

  template.push({
    id: 'help',
    label: 'עזרה',
    submenu: [
      ...(isMac ? [] : [{ id: 'about', label: 'אודות', click: () => actions.about() }]),
      { id: 'openDataFolder', label: 'פתח את תיקיית הנתונים', click: () => actions.openDataFolder() }
    ]
  });

  return template;
}

// Logging in to the site, cancelling a login in progress, or logging out
function accountItem(account, actions) {
  const status = account || { configured: false, available: false, loggedIn: false, loggingIn: false };
  if (status.loggedIn) {
    return { id: 'account', label: `התנתקות מהאתר (${status.username})`, click: () => actions.logout() };
  }
  if (status.loggingIn) {
    return { id: 'account', label: 'ביטול ההתחברות לאתר (ממתין לדפדפן)', click: () => actions.cancelLogin() };
  }
  // Logged out by the site (the access expired or was revoked): said here
  let label = status.problem ? 'התחברות מחדש לאתר המכלול (ההתחברות פגה)...' : 'התחברות לאתר המכלול...';
  if (!status.configured) {
    label = 'התחברות לאתר המכלול (היישום טרם נרשם באתר)';
  } else if (!status.available) {
    label = 'התחברות לאתר המכלול (לא במצב פיתוח)';
  }
  return { id: 'account', label, enabled: Boolean(status.available), click: () => actions.login() };
}

// The alerts and messages of the account on the site, with the number of
// unread ones: opens (or closes) their side panel
function notificationsItem(notifications, actions) {
  const loggedIn = Boolean(notifications && notifications.loggedIn);
  const unread = loggedIn ? notifications.unread : 0;
  return {
    id: 'notifications',
    label: unread ? `התראות והודעות מהאתר (${unread} שלא נקראו)` : 'התראות והודעות מהאתר',
    enabled: loggedIn,
    click: () => actions.showNotifications()
  };
}

// The local edits waiting to be uploaded, with their number: opens (or
// closes) their screen, while the wiki runs
function outboxItem(outbox, running, actions) {
  const pending = (outbox && outbox.pending) || 0;
  const conflicts = (outbox && outbox.conflicts) || 0;
  const total = pending + conflicts;
  let count = '';
  if (conflicts) {
    count = ` (${total}, ${conflicts === 1 ? 'אחת מהן בהתנגשות' : `${conflicts} מהן בהתנגשות`})`;
  } else if (total) {
    count = ` (${total})`;
  }
  return { id: 'outbox', label: `עריכות ממתינות להעלאה${count}`, enabled: running, click: () => actions.showOutbox() };
}

// Find a menu item (or submenu) of a template by its id, for tests and updates
function findItem(template, id) {
  for (const item of template) {
    if (item.id === id) {
      return item;
    }
    if (Array.isArray(item.submenu)) {
      const found = findItem(item.submenu, id);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

module.exports = { APP_NAME, buildMenuTemplate, findItem };
