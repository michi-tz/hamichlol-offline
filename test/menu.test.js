// The application menu (src/menu.js), built from the app's state.

const { describe, it } = require('mocha');
const { expect } = require('chai');

const { buildMenuTemplate, findItem } = require('../src/menu');

const ACTIONS = [
  'start', 'stop', 'restart', 'upgrade', 'retrySettings', 'importFile', 'login', 'cancelLogin', 'logout', 'showNotifications', 'showOutbox', 'quit', 'wikiHome', 'wikiBack', 'wikiForward', 'wikiReload',
  'wikiOpenExternal', 'zoomIn', 'zoomOut', 'zoomReset', 'toggleDevTools', 'about', 'openDataFolder'
];

// Actions that record which of them was called
function recordingActions() {
  const calls = [];
  const actions = Object.fromEntries(ACTIONS.map(name => [name, () => calls.push(name)]));
  return { actions, calls };
}

const STATES = {
  notInstalled: { installed: false, running: false, busy: null, wikiShown: false },
  stopped: { installed: true, running: false, busy: null, wikiShown: false },
  running: { installed: true, running: true, busy: null, wikiShown: true },
  busy: { installed: true, running: true, busy: 'restart', wikiShown: true }
};

function build(state, platform = 'linux') {
  return buildMenuTemplate(state, recordingActions().actions, { platform });
}

// Every item of the template, submenus included
function allItems(template) {
  return template.flatMap(item => [item, ...(Array.isArray(item.submenu) ? allItems(item.submenu) : [])]);
}

describe('Application menu', function() {
  it('should have the Hebrew menus in order', function() {
    expect(build(STATES.stopped).map(menu => menu.label))
      .to.deep.equal(['שרתים', 'ויקי', 'סנכרון', 'תצוגה', 'עריכה', 'עזרה']);
  });

  it('should keep the standard application menu first on macOS', function() {
    const template = build(STATES.stopped, 'darwin');
    expect(template[0].label).to.equal('המכלול אופליין');
    expect(template[0].submenu.map(item => item.role).filter(Boolean)).to.include.members(['hide', 'hideOthers', 'unhide']);
    expect(template.slice(1).map(menu => menu.label)).to.deep.equal(['שרתים', 'ויקי', 'סנכרון', 'תצוגה', 'עריכה', 'עזרה']);
    // Quit and about live in the application menu there
    expect(findItem(template, 'quit')).to.be.null;
    expect(template[0].submenu.map(item => item.id)).to.include('about');
    const help = template[template.length - 1];
    expect(help.submenu.map(item => item.id)).to.not.include('about');
  });

  it('should only offer what can be done in each state', function() {
    const enabled = (state, id) => findItem(build(state), id).enabled;
    const table = Object.fromEntries(Object.entries(STATES).map(([name, state]) => [name, {
      start: enabled(state, 'start'),
      stop: enabled(state, 'stop'),
      restart: enabled(state, 'restart'),
      wiki: enabled(state, 'wikiHome')
    }]));

    expect(table).to.deep.equal({
      notInstalled: { start: false, stop: false, restart: false, wiki: false },
      stopped: { start: true, stop: false, restart: false, wiki: false },
      running: { start: false, stop: true, restart: true, wiki: true },
      busy: { start: false, stop: false, restart: false, wiki: true }
    });
  });

  it('should list start, stop, restart, the upgrade and quit under "servers"', function() {
    const servers = build(STATES.stopped)[0].submenu;
    expect(servers.map(item => item.label || item.type))
      .to.deep.equal(['הפעל שרתים', 'עצור שרתים', 'הפעל מחדש', 'separator', 'שדרג את MediaWiki', 'separator', 'יציאה']);
    expect(findItem(build(STATES.notInstalled), 'quit').enabled).to.not.equal(false);
  });

  it('should offer the MediaWiki upgrade only when there is one and nothing else runs', function() {
    const upgrade = { from: '1.43.11', to: '1.46.2' };
    for (const state of Object.values(STATES)) {
      expect(findItem(build(state), 'upgrade').enabled).to.be.false;
    }
    const offered = findItem(build({ ...STATES.stopped, upgrade }), 'upgrade');
    expect(offered.enabled).to.be.true;
    expect(offered.label).to.include('1.46.2');
    // Also while the wiki is shown: the operation stops and restarts the servers
    expect(findItem(build({ ...STATES.running, upgrade }), 'upgrade').enabled).to.be.true;
    expect(findItem(build({ ...STATES.busy, upgrade }), 'upgrade').enabled).to.be.false;

    const { actions, calls } = recordingActions();
    findItem(buildMenuTemplate({ ...STATES.stopped, upgrade }, actions, { platform: 'linux' }), 'upgrade').click();
    expect(calls).to.deep.equal(['upgrade']);
  });

  it('should offer to retry the update of the wiki settings only after it failed', function() {
    const failed = { reason: 'settings-update-failed', since: null, message: 'x', details: null };
    for (const state of Object.values(STATES)) {
      expect(findItem(build(state), 'retrySettings')).to.be.null;
    }
    // Not while a cut-off update is still to be undone (the next start does that)
    expect(findItem(build({ ...STATES.stopped, syncBlocked: { ...failed, reason: 'settings-update-unfinished' } }), 'retrySettings')).to.be.null;

    for (const [state, enabled] of [[STATES.stopped, true], [STATES.running, true], [STATES.busy, false]]) {
      const item = findItem(build({ ...state, syncBlocked: failed }), 'retrySettings');
      expect(item.enabled).to.equal(enabled);
      expect(item.label).to.include('הגדרות הוויקי');
    }
    const { actions, calls } = recordingActions();
    findItem(buildMenuTemplate({ ...STATES.stopped, syncBlocked: failed }, actions, { platform: 'linux' }), 'retrySettings').click();
    expect(calls).to.deep.equal(['retrySettings']);
  });

  it('should enable every wiki command only while the wiki is shown', function() {
    for (const [state, expected] of [[STATES.stopped, false], [STATES.running, true]]) {
      const wiki = findItem(build(state), 'wiki');
      expect(wiki.submenu.filter(item => item.type !== 'separator').map(item => item.label))
        .to.deep.equal(['עמוד ראשי', 'אחורה', 'קדימה', 'רענון', 'פתח בדפדפן חיצוני']);
      for (const item of wiki.submenu.filter(entry => entry.type !== 'separator')) {
        expect(item.enabled, item.label).to.equal(expected);
      }
    }
  });

  it('should offer importing an export file only while the wiki runs and nothing else is done', function() {
    const enabled = state => findItem(build(state), 'importFile').enabled;
    expect(enabled(STATES.running)).to.be.true;
    expect(enabled(STATES.stopped)).to.be.false;
    expect(enabled(STATES.notInstalled)).to.be.false;
    expect(enabled(STATES.busy)).to.be.false;
    expect(enabled({ ...STATES.running, devMode: true })).to.be.false;
    expect(enabled({ ...STATES.running, syncBlocked: { reason: 'settings-update-failed' } })).to.be.false;

    const { actions, calls } = recordingActions();
    findItem(buildMenuTemplate(STATES.running, actions, { platform: 'linux' }), 'importFile').click();
    expect(calls).to.deep.equal(['importFile']);
  });

  it('should offer to log in to the site, wait for the browser, and log out', function() {
    const account = status => findItem(build({ ...STATES.stopped, account: status }), 'account');
    const base = { configured: true, available: true, loggedIn: false, loggingIn: false, username: null };

    expect(account(base)).to.include({ label: 'התחברות לאתר המכלול...', enabled: true });
    // Not tied to the local servers
    expect(findItem(build({ ...STATES.notInstalled, account: base }), 'account').enabled).to.be.true;
    expect(account({ ...base, configured: false, available: false }).label).to.include('היישום טרם נרשם');
    expect(account({ ...base, configured: false, available: false }).enabled).to.be.false;
    expect(account({ ...base, available: false }).label).to.include('לא במצב פיתוח');
    expect(account({ ...base, loggingIn: true }).label).to.include('ביטול ההתחברות');
    expect(account({ ...base, problem: 'פגה' })).to.include({ label: 'התחברות מחדש לאתר המכלול (ההתחברות פגה)...', enabled: true });
    expect(account({ ...base, loggedIn: true, username: 'מוטי בוט' }).label).to.equal('התנתקות מהאתר (מוטי בוט)');
    // No account state (e.g. before it is known): nothing to click
    expect(findItem(build(STATES.running), 'account').enabled).to.be.false;

    for (const [status, action] of [[base, 'login'], [{ ...base, loggingIn: true }, 'cancelLogin'], [{ ...base, loggedIn: true, username: 'א' }, 'logout']]) {
      const { actions, calls } = recordingActions();
      findItem(buildMenuTemplate({ ...STATES.running, account: status }, actions, { platform: 'linux' }), 'account').click();
      expect(calls).to.deep.equal([action]);
    }
  });

  it('should offer the notifications while logged in, with the number of unread ones', function() {
    const item = notifications => findItem(build({ ...STATES.stopped, notifications }), 'notifications');
    expect(item(undefined)).to.include({ label: 'התראות והודעות מהאתר', enabled: false });
    expect(item({ loggedIn: false, unread: 0 })).to.include({ enabled: false });
    expect(item({ loggedIn: true, unread: 0 })).to.include({ label: 'התראות והודעות מהאתר', enabled: true });
    expect(item({ loggedIn: true, unread: 3 })).to.include({ label: 'התראות והודעות מהאתר (3 שלא נקראו)', enabled: true });
    const { actions, calls } = recordingActions();
    findItem(buildMenuTemplate({ ...STATES.running, notifications: { loggedIn: true, unread: 1 } }, actions, { platform: 'linux' }), 'notifications').click();
    expect(calls).to.deep.equal(['showNotifications']);
  });

  it('should count the local edits waiting to be uploaded, and the conflicts among them, and open their screen while the wiki runs', function() {
    const item = (outbox, state = STATES.running) => findItem(build({ ...state, outbox }), 'outbox');
    expect(item(undefined).label).to.equal('עריכות ממתינות להעלאה');
    expect(item({ pending: 0, conflicts: 0 }).label).to.equal('עריכות ממתינות להעלאה');
    expect(item({ pending: 3, conflicts: 0 }).label).to.equal('עריכות ממתינות להעלאה (3)');
    expect(item({ pending: 3, conflicts: 1 }).label).to.equal('עריכות ממתינות להעלאה (4, אחת מהן בהתנגשות)');
    expect(item({ pending: 0, conflicts: 2 }).label).to.equal('עריכות ממתינות להעלאה (2, 2 מהן בהתנגשות)');
    expect(item({ pending: 3, conflicts: 1 }).enabled).to.be.true;
    // Also while busy (it only shows, and uploads one at a time itself)
    expect(item({ pending: 1, conflicts: 0 }, STATES.busy).enabled).to.be.true;
    for (const state of [STATES.stopped, STATES.notInstalled]) {
      expect(item({ pending: 3, conflicts: 1 }, state).enabled).to.be.false;
    }
    const { actions, calls } = recordingActions();
    findItem(buildMenuTemplate({ ...STATES.running, outbox: { pending: 1, conflicts: 0 } }, actions, { platform: 'linux' }), 'outbox').click();
    expect(calls).to.deep.equal(['showOutbox']);
  });

  it('should hold only disabled placeholders under "sync" besides the account, notifications and the import', function() {
    const sync = findItem(build(STATES.running), 'sync');
    const others = sync.submenu.filter(item => item.type !== 'separator' && !['importFile', 'account', 'notifications', 'outbox'].includes(item.id));
    expect(others.length).to.be.within(1, 3);
    for (const item of others) {
      expect(item.enabled).to.be.false;
      expect(item.click).to.be.undefined;
      expect(item.label).to.include('בקרוב');
    }
  });

  it('should keep the standard editing commands, so shortcuts work in forms and in the wiki', function() {
    const roles = findItem(build(STATES.running), 'edit').submenu.map(item => item.role).filter(Boolean);
    expect(roles).to.include.members(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
  });

  it('should offer zoom, full screen and developer tools under "view"', function() {
    const template = build(STATES.running);
    for (const id of ['zoomIn', 'zoomOut', 'zoomReset', 'devTools']) {
      expect(findItem(template, id).accelerator, id).to.be.a('string');
    }
    expect(findItem(template, 'fullScreen').role).to.equal('togglefullscreen');
  });

  it('should call the matching action for every command', function() {
    const { actions, calls } = recordingActions();
    const template = buildMenuTemplate(STATES.running, actions, { platform: 'linux' });
    const ids = {
      start: 'start', stop: 'stop', restart: 'restart', quit: 'quit',
      wikiHome: 'wikiHome', wikiBack: 'wikiBack', wikiForward: 'wikiForward', wikiReload: 'wikiReload',
      wikiOpenExternal: 'wikiOpenExternal', zoomIn: 'zoomIn', zoomOut: 'zoomOut', zoomReset: 'zoomReset',
      devTools: 'toggleDevTools', about: 'about', openDataFolder: 'openDataFolder'
    };
    for (const [id, action] of Object.entries(ids)) {
      findItem(template, id).click();
      expect(calls.pop(), id).to.equal(action);
    }
  });

  it('should only describe the menu, without calling anything', function() {
    const { actions, calls } = recordingActions();
    buildMenuTemplate(STATES.running, actions, { platform: 'win32' });
    expect(calls).to.be.empty;
  });

  it('should give every command a label and no duplicate ids', function() {
    const items = allItems(build(STATES.running));
    const ids = items.map(item => item.id).filter(Boolean);
    expect(new Set(ids).size).to.equal(ids.length);
    for (const item of items) {
      if (item.type !== 'separator' && !item.role) {
        expect(item.label, JSON.stringify(item.id)).to.be.a('string').and.not.empty;
      }
    }
  });
});
