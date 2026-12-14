// The Electron main process (src/main.js), loaded with a stand-in for the
// "electron" module so no window or display is needed. Covers what the main
// process adds on top of the server manager: the IPC interface used by the
// page, error reporting, and the window and quit handling.

const { describe, it, before, after, beforeEach } = require('mocha');
const { expect } = require('chai');
const { EventEmitter } = require('events');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const { pathToFileURL } = require('url');

const { VALID_CONFIG, makeTempDir, removeDir, delay, setEnv } = require('./helpers');
const { findItem } = require('../src/menu');
const { WIKI_BAR_HEIGHT } = require('../src/wiki-view');

const MAIN = require.resolve('../src/main');
const SERVER_MANAGER = require.resolve('../src/server-manager');
// Modules that take what they need from "electron" when they are loaded
const ELECTRON_USERS = [MAIN, require.resolve('../src/wiki-view'), require.resolve('../src/menu'), require.resolve('../src/overlay-view'), require.resolve('../src/notifications-panel')];
// Loaded by main.js; reloaded with it, so their listeners and their copy of
// the server manager are those of the main.js under test
const SYNC_MODULES = ['packages', 'background', 'state', 'export-reader', 'account', 'notifications', 'outbox', 'local-wiki', 'remote-api', 'site']
  .map(name => require.resolve(`../src/sync/${name}`));

// A stand-in for a page's webContents: records what is sent to it and the
// handlers registered on it
class FakeWebContents extends EventEmitter {
  constructor(owner) {
    super();
    this.owner = owner;
    this.sent = [];
    this.url = '';
    this.title = '';
    this.history = [];
    this.historyIndex = -1;
    this.zoomLevel = 0;
    this.devToolsToggled = 0;
    this.closed = false;
    this.focused = 0;
    this.permissionHandler = null;
    // The requests made through the page's session, and what they answer:
    // the local API's edit token and siteinfo, with the flag of the hooks of
    // a resolution (tokenAnswer: a JSON body, or an Error)
    this.fetches = [];
    this.tokenAnswer = { batchcomplete: true, query: { tokens: { csrftoken: '0123456789abcdef0123456789abcdef+\\' }, general: { sitename: 'המכלול', hamichlolresolve: 3 } } };
    // What was cleared of the session's storage, in turn
    this.cleared = [];
    // The session's listener of the headers of every request (Electron keeps
    // one per session), and how many times one was set
    this.beforeSendHeaders = null;
    this.beforeSendHeadersSet = 0;
    this.session = {
      clearStorageData: async options => {
        this.cleared.push({ ...options, loadsBefore: (this.loads || []).length });
      },
      webRequest: {
        onBeforeSendHeaders: listener => {
          this.beforeSendHeaders = listener;
          this.beforeSendHeadersSet += 1;
          this.beforeSendHeadersLoadsBefore = (this.loads || []).length;
        }
      },
      setPermissionRequestHandler: handler => {
        this.permissionHandler = handler;
      },
      fetch: async (url, options) => {
        this.fetches.push({ url, options });
        if (this.tokenAnswer instanceof Error) {
          throw this.tokenAnswer;
        }
        return new Response(JSON.stringify(this.tokenAnswer), { headers: { 'Content-Type': 'application/json' } });
      }
    };
    // Where a posted form ends up (answerPost(url, options) gives the address
    // shown after it: the form itself, or the page MediaWiki redirected to)
    this.answerPost = null;
  }

  send(channel, message) {
    if (this.owner.destroyed) {
      throw new Error('Object has been destroyed');
    }
    this.sent.push([channel, message]);
  }

  setWindowOpenHandler(handler) {
    this.windowOpenHandler = handler;
  }

  // As Electron does: a file URL, with forward slashes also on Windows
  // (file:///C:/...), so the page's name ends the address there too
  loadFile(file) {
    this.url = pathToFileURL(file).href;
    return Promise.resolve();
  }

  loadURL(url, options) {
    this.loads = [...(this.loads || []), { url, options }];
    if (options && options.postData && this.answerPost) {
      url = this.answerPost(url, options);
    }
    this.history = this.history.slice(0, this.historyIndex + 1).concat(url);
    this.historyIndex = this.history.length - 1;
    this.url = url;
    this.emit('did-navigate');
    return Promise.resolve();
  }

  getURL() { return this.url; }
  getTitle() { return this.title; }
  // The history methods directly on webContents are deprecated, so the stand-in
  // only has them here
  get navigationHistory() {
    return {
      canGoBack: () => this.historyIndex > 0,
      canGoForward: () => this.historyIndex < this.history.length - 1,
      goBack: () => { this.historyIndex -= 1; this.url = this.history[this.historyIndex]; },
      goForward: () => { this.historyIndex += 1; this.url = this.history[this.historyIndex]; },
      getActiveIndex: () => this.historyIndex,
      getEntryAtIndex: index => (index >= 0 && index < this.history.length ? { url: this.history[index] } : null),
      removeEntryAtIndex: index => {
        if (index === this.historyIndex || index < 0 || index >= this.history.length) {
          return false;
        }
        this.removedEntries = [...(this.removedEntries || []), index];
        this.history.splice(index, 1);
        if (index < this.historyIndex) {
          this.historyIndex -= 1;
        }
        return true;
      }
    };
  }
  reload() { this.reloaded = (this.reloaded || 0) + 1; }
  focus() { this.focused += 1; }
  getZoomLevel() { return this.zoomLevel; }
  setZoomLevel(level) { this.zoomLevel = level; }
  toggleDevTools() { this.devToolsToggled += 1; }
  isDestroyed() { return this.closed; }
  close() { this.closed = true; }
}

function createFakeElectron(tempDir, { gotLock = true } = {}) {
  const windows = [];
  const views = [];

  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.minimized = false;
      this.focused = 0;
      this.shown = false;
      this.title = options.title;
      this.contentSize = [options.width, options.height - 25];
      // The window's root view, which holds the views shown over the page
      const children = [];
      this.contentView = {
        children,
        addChildView: view => {
          if (!children.includes(view)) {
            children.push(view);
          }
        },
        removeChildView: view => {
          if (children.includes(view)) {
            children.splice(children.indexOf(view), 1);
          }
        }
      };
      this.webContents = new FakeWebContents(this);
      windows.push(this);
    }

    // Sent messages, in the order they were sent
    get sent() {
      return this.webContents.sent;
    }

    loadFile(file) {
      this.loadedFile = file;
    }

    isDestroyed() {
      return this.destroyed;
    }

    isMinimized() {
      if (this.destroyed) {
        throw new Error('Object has been destroyed');
      }
      return this.minimized;
    }

    restore() {
      this.minimized = false;
    }

    focus() {
      this.focused += 1;
    }

    show() {
      this.shown = true;
    }

    setTitle(title) {
      this.title = title;
    }

    getTitle() {
      return this.title;
    }

    getContentSize() {
      return this.contentSize;
    }

    // The view shown over the page, if any (for the tests; not Electron's API)
    shownView() {
      expect(this.contentView.children.length).to.be.at.most(1);
      return this.contentView.children[0] || null;
    }

    // What Electron does when the user closes the window
    close() {
      this.destroyed = true;
      this.emit('closed');
    }

    static getAllWindows() {
      return windows.filter(window => !window.destroyed);
    }
  }

  class WebContentsView {
    constructor(options) {
      this.options = options;
      this.bounds = null;
      this.webContents = new FakeWebContents(this);
      views.push(this);
    }

    setBounds(bounds) {
      this.bounds = bounds;
    }

    getBounds() {
      return this.bounds;
    }

    setBackgroundColor(color) {
      this.backgroundColor = color;
    }
  }

  const app = new EventEmitter();
  app.quitCalls = 0;
  app.quit = () => {
    app.quitCalls += 1;
  };
  app.requestSingleInstanceLock = () => gotLock;
  app.getPath = name => path.join(tempDir, name);
  app.getVersion = () => '1.2.3';
  // Chromium's interface language: Hebrew, as the app asks for
  app.getLocale = () => 'he';
  app.isReady = () => true;
  app.whenReady = () => Promise.resolve();
  app.switches = {};
  app.commandLine = {
    appendSwitch: (name, value) => {
      app.switches[name] = value;
    }
  };

  const handlers = {};
  const ipcMain = {
    handle: (channel, handler) => {
      handlers[channel] = handler;
    }
  };

  // Chromium's network stack, which the app downloads through
  const netRequests = [];
  const net = {
    fetch: async (url, options) => {
      netRequests.push([url, options]);
      return new Response('from electron net');
    }
  };


  // The menu as the app last set it: the template it was built from
  const menu = { current: null, builds: 0 };
  const Menu = {
    buildFromTemplate: template => {
      menu.builds += 1;
      return { template };
    },
    setApplicationMenu: built => {
      menu.current = built.template;
    }
  };

  const shell = {
    opened: [],
    openedPaths: [],
    openExternal: url => {
      shell.opened.push(url);
      return Promise.resolve();
    },
    openPath: dir => {
      shell.openedPaths.push(dir);
      return Promise.resolve('');
    }
  };

  const dialog = {
    shown: [],
    // What the next open dialogs answer, in turn; cancelled when none is left
    openAnswers: [],
    opened: [],
    showMessageBox: (...args) => {
      dialog.shown.push(args[args.length - 1]);
      return Promise.resolve({ response: 0 });
    },
    // The questions asked synchronously, and what they answer, in turn (the
    // second button when none is left)
    syncShown: [],
    syncAnswers: [],
    showMessageBoxSync: (...args) => {
      dialog.syncShown.push(args[args.length - 1]);
      return dialog.syncAnswers.length ? dialog.syncAnswers.shift() : 1;
    },
    showOpenDialog: (...args) => {
      dialog.opened.push(args[args.length - 1]);
      const file = dialog.openAnswers.shift();
      return Promise.resolve(file ? { canceled: false, filePaths: [file] } : { canceled: true, filePaths: [] });
    }
  };

  const clipboard = {
    written: [],
    writeText: text => {
      clipboard.written.push(text);
    }
  };

  return {
    electron: { app, BrowserWindow, WebContentsView, Menu, ipcMain, net, shell, dialog, clipboard },
    clipboard,
    app,
    windows,
    views,
    handlers,
    netRequests,
    menu,
    shell,
    dialog
  };
}

describe('Electron main process', function() {
  this.timeout(20000);

  let tempDir;
  let restoreEnv;
  let originalLoad;
  let fake;
  let serverManager;

  // Load a fresh copy of main.js (and of the server manager it configures)
  // against a fake Electron.
  async function loadMain(options) {
    fake = createFakeElectron(tempDir, options);
    for (const module of [...ELECTRON_USERS, ...SYNC_MODULES, SERVER_MANAGER]) {
      delete require.cache[module];
    }
    Module._load = function(request, ...rest) {
      return request === 'electron' ? fake.electron : originalLoad.call(this, request, ...rest);
    };
    try {
      require(MAIN);
    } finally {
      Module._load = originalLoad;
    }
    serverManager = require(SERVER_MANAGER);
    await delay(20); // let app.whenReady() callbacks run
    return fake;
  }

  // A request from the page that uses `channel`: the screen of the local edits
  // for its channels, the window's page for the others
  const senderOf = channel => {
    if (/^(hide-outbox|outbox-)/.test(channel)) {
      const view = fake.views.find(item => item.webContents.getURL().endsWith('/outbox.html') && !item.webContents.isDestroyed());
      return view ? view.webContents : undefined;
    }
    const window = fake.windows.find(item => !item.destroyed);
    return window ? window.webContents : undefined;
  };
  const invoke = (channel, ...args) => fake.handlers[channel]({ sender: senderOf(channel) }, ...args);
  const stateUpdates = window => window.sent.filter(([channel]) => channel === 'state-changed').map(([, state]) => state);

  before(function() {
    originalLoad = Module._load;
  });

  beforeEach(async function() {
    if (serverManager) {
      await serverManager.stopServers();
    }
    removeDir(tempDir);
    tempDir = makeTempDir('main');
    if (restoreEnv) {
      restoreEnv();
    }
    restoreEnv = setEnv({ DEV_MODE: 'true', HAMICHLOL_DATA_DIR: undefined });
  });

  after(async function() {
    if (serverManager) {
      await serverManager.stopServers();
    }
    // Later suites must get the instance they required at load time back
    for (const module of ELECTRON_USERS) {
      delete require.cache[module];
    }
    if (restoreEnv) {
      restoreEnv();
    }
    removeDir(tempDir);
  });

  describe('Start-up', function() {
    it('should open one window showing the app page', async function() {
      const { windows } = await loadMain();

      expect(windows).to.have.lengthOf(1);
      expect(windows[0].loadedFile).to.equal(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
    });

    it('should keep its data in the user data folder, not next to the program', async function() {
      process.env.DEV_MODE = 'false';
      await loadMain();

      expect(serverManager.getPaths().dataPath).to.equal(path.join(tempDir, 'userData', 'data'));
    });

    it('should remove stand-ins an earlier version\'s dev mode left in the real data', async function() {
      process.env.DEV_MODE = 'false';
      const { DOWNLOADS } = require('../src/versions');
      const phpDir = path.join(tempDir, 'userData', 'data', 'server', `php-${DOWNLOADS.php.version}`);
      fs.mkdirSync(phpDir, { recursive: true });
      fs.writeFileSync(path.join(phpDir, 'php.exe'), 'MOCK PHP EXE');

      await loadMain();

      expect(fs.existsSync(phpDir)).to.be.false;
    });

    it('should keep dev mode\'s stand-in files apart from the real data', async function() {
      // In the real data folder they would be taken for downloaded servers
      await loadMain();

      expect(serverManager.getPaths().dataPath).to.equal(path.join(tempDir, 'userData', 'data-dev'));
    });

    it('should use HAMICHLOL_DATA_DIR when it is set', async function() {
      process.env.HAMICHLOL_DATA_DIR = path.join(tempDir, 'custom');
      await loadMain();

      expect(serverManager.getPaths().dataPath).to.equal(path.join(tempDir, 'custom'));
    });

    it('should download through Electron\'s network stack, naming the app', async function() {
      await loadMain();
      const target = path.join(tempDir, 'file.bin');
      fs.mkdirSync(tempDir, { recursive: true });

      // Any failure here would come after the request was made; only the
      // route the request takes matters
      await serverManager._internal.downloadAndExtract(['https://example.invalid/a.zip'], target).catch(() => {});
      await serverManager._internal.downloadAndExtract(['https://releases.wikimedia.org/b.zip'], target).catch(() => {});

      expect(fake.netRequests).to.deep.equal([
        ['https://example.invalid/a.zip', { redirect: 'follow' }],
        // Wikimedia's servers are told which program asks (see server-manager's downloadOptions)
        ['https://releases.wikimedia.org/b.zip', { redirect: 'follow', headers: { 'User-Agent': 'HamichlolOffline/1.2.3 (https://github.com/michi-tz/hamichlol-offline)' } }]
      ]);
    });

    it('should only push messages the page listens to, and no status texts', async function() {
      await loadMain();
      const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
      const listened = new Set([...page.matchAll(/ipcRenderer\.on\('([^']+)'/g)].map(match => match[1]));

      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      await invoke('start-servers');
      await invoke('stop-servers');

      const sent = new Set(fake.windows[0].sent.map(([channel]) => channel));
      expect(sent).to.include('state-changed');
      for (const channel of sent) {
        expect(listened, channel).to.include(channel);
      }
      // The page draws its status from the state alone: a separately pushed
      // text could arrive after the state it belongs to and leave it stale
      expect(sent).to.not.include('status-update');
      expect(listened).to.not.include('status-update');
    });

    it('should register every channel the page uses', async function() {
      await loadMain();
      const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
      const used = [...page.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(match => match[1]);

      expect(used).to.not.be.empty;
      for (const channel of new Set(used)) {
        expect(fake.handlers, channel).to.have.property(channel);
      }
    });

    it('should register every channel the overlays use', async function() {
      await loadMain();
      for (const file of ['renderer/panel.html', 'outbox-preload.js']) {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
        const used = [...source.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(match => match[1]);
        expect(used, file).to.not.be.empty;
        for (const channel of new Set(used)) {
          expect(fake.handlers, `${file}: ${channel}`).to.have.property(channel);
        }
      }
    });

    it('should quit at once when another instance is already running', async function() {
      const { app, windows } = await loadMain({ gotLock: false });

      expect(app.quitCalls).to.equal(1);
      expect(windows).to.have.lengthOf(0);
    });
  });

  describe('Requests from the page', function() {
    beforeEach(() => loadMain());

    it('should report the current status', async function() {
      const status = await invoke('get-status');

      expect(status).to.include({ downloaded: false, installed: false, running: false, devMode: true });
      expect(status.tools).to.have.keys(['php', 'database', 'mediawiki']);
      expect(status.versions).to.have.keys(['php', 'mariadb', 'mediawiki']);
    });

    it('should return a status the page can receive (plain data only)', async function() {
      const status = await invoke('get-status');
      expect(JSON.parse(JSON.stringify(status))).to.deep.equal(status);
    });

    it('should run the three steps and report success for each', async function() {
      expect(await invoke('download-servers')).to.deep.equal({ success: true });
      expect((await invoke('get-status')).downloaded).to.be.true;

      expect(await invoke('install-mediawiki', VALID_CONFIG)).to.deep.equal({ success: true });
      expect((await invoke('get-status')).installed).to.be.true;

      const started = await invoke('start-servers');
      expect(started.success).to.be.true;
      expect(started.phpPort).to.be.a('number');
      expect(started.mysqlPort).to.be.a('number');
      expect(await invoke('get-status')).to.include({ running: true, phpPort: started.phpPort });

      expect(await invoke('stop-servers')).to.deep.equal({ success: true });
      expect((await invoke('get-status')).running).to.be.false;
    });

    it('should return errors as data instead of throwing', async function() {
      const tooEarly = await invoke('start-servers');
      expect(tooEarly.success).to.be.false;
      expect(tooEarly.error).to.be.a('string').and.not.empty;

      await invoke('download-servers');
      const invalid = await invoke('install-mediawiki', { ...VALID_CONFIG, adminPassword: 'short' });
      expect(invalid.success).to.be.false;
      expect(invalid.error).to.include('10');

      const missing = await invoke('install-mediawiki', undefined);
      expect(missing.success).to.be.false;
    });

    it('should keep working when the window was closed during an operation', async function() {
      fake.windows[0].close();

      expect(await invoke('download-servers')).to.deep.equal({ success: true });
      expect(await invoke('stop-servers')).to.deep.equal({ success: true });
    });
  });

  describe('The window', function() {
    beforeEach(() => loadMain());

    it('should only appear once its page is ready, with a fitting size, title and background', function() {
      const [window] = fake.windows;

      expect(window.options).to.include({ show: false, title: 'המכלול אופליין' });
      expect(window.options.minWidth).to.be.within(600, window.options.width);
      expect(window.options.minHeight).to.be.within(400, window.options.height);
      expect(window.options.backgroundColor).to.match(/^#[0-9a-f]{6}$/i);
      expect(window.shown).to.be.false;

      window.emit('ready-to-show');
      expect(window.shown).to.be.true;
    });

    it('should ask Chromium for a Hebrew (right-to-left) interface', function() {
      expect(fake.app.switches).to.include({ lang: 'he' });
    });

    it('should keep the app page apart from the wiki: no title changes from the page', function() {
      let prevented = false;
      fake.windows[0].emit('page-title-updated', { preventDefault: () => { prevented = true; } });
      expect(prevented).to.be.true;
    });
  });

  describe('Application menu', function() {
    beforeEach(() => loadMain());

    const item = id => findItem(fake.menu.current, id);
    const labels = () => fake.menu.current.map(entry => entry.label);

    it('should replace the default menu with a Hebrew one', function() {
      expect(fake.menu.current).to.be.an('array');
      expect(labels()).to.include.members(['שרתים', 'ויקי', 'סנכרון', 'תצוגה', 'עריכה', 'עזרה']);
    });

    it('should enable only what can be done in each state', async function() {
      expect(item('start').enabled, 'start before install').to.be.false;
      expect(item('stop').enabled).to.be.false;
      expect(item('wikiHome').enabled).to.be.false;

      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      expect(item('start').enabled).to.be.true;
      expect(item('stop').enabled).to.be.false;
      expect(item('restart').enabled).to.be.false;

      await invoke('start-servers');
      expect(item('start').enabled).to.be.false;
      expect(item('stop').enabled).to.be.true;
      expect(item('restart').enabled).to.be.true;
      for (const id of ['wikiHome', 'wikiBack', 'wikiForward', 'wikiReload', 'wikiOpenExternal']) {
        expect(item(id).enabled, id).to.be.true;
      }

      await invoke('stop-servers');
      expect(item('start').enabled).to.be.true;
      expect(item('wikiHome').enabled).to.be.false;
    });

    it('should disable the server commands while an operation runs', async function() {
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);

      const starting = invoke('start-servers');
      expect(item('start').enabled).to.be.false;
      expect(item('stop').enabled).to.be.false;
      // A second operation at the same time is refused, not run
      const second = await invoke('stop-servers');
      expect(second.success).to.be.false;

      expect((await starting).success).to.be.true;
      expect(item('stop').enabled).to.be.true;
    });

    it('should start and stop the servers from the menu, like the buttons do', async function() {
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);

      const before = stateUpdates(fake.windows[0]).length;
      await item('start').click();
      expect(serverManager.getStatus().running).to.be.true;
      // The page learns of an operation it did not start from the state alone:
      // first busy, then the result
      const updates = stateUpdates(fake.windows[0]).slice(before);
      expect(updates[0]).to.include({ busy: 'start', running: false });
      const lastState = updates.pop();
      expect(lastState).to.include({ running: true, busy: null, wikiShown: true });

      await item('restart').click();
      expect(serverManager.getStatus().running).to.be.true;

      await item('stop').click();
      expect(serverManager.getStatus().running).to.be.false;
      expect(stateUpdates(fake.windows[0]).pop()).to.include({ running: false, wikiShown: false });
    });

    it('should offer no site synchronisation in dev mode, which has no real wiki to import into', function() {
      const sync = fake.menu.current.find(entry => entry.label === 'סנכרון');
      const entries = sync.submenu.filter(entry => entry.type !== 'separator');
      expect(entries).to.not.be.empty;
      for (const entry of entries) {
        expect(entry.enabled, entry.label).to.be.false;
      }
    });

    it('should show an about box with the version', async function() {
      await item('about').click();
      expect(fake.dialog.shown).to.have.lengthOf(1);
      expect(fake.dialog.shown[0].message).to.equal('המכלול אופליין');
      expect(fake.dialog.shown[0].detail).to.include('1.2.3');
    });

    it('should offer no login to the site in dev mode, which reaches no site', function() {
      expect(item('account')).to.include({ enabled: false });
      expect(item('account').label).to.include('לא במצב פיתוח');
      expect(stateUpdates(fake.windows[0]).pop().account).to.include({ configured: true, available: false, loggedIn: false });
    });

    it('should do nothing when choosing the export file to import is cancelled', async function() {
      const before = stateUpdates(fake.windows[0]).length;
      const result = await item('importFile').click();
      expect(result).to.include({ success: false, canceled: true });
      expect(fake.dialog.opened).to.have.lengthOf(1);
      expect(fake.dialog.shown).to.deep.equal([]);
      expect(stateUpdates(fake.windows[0])).to.have.lengthOf(before);
    });

    it('should refuse to import in dev mode, and say why', async function() {
      fake.dialog.openAnswers.push('/nowhere/export.xml');
      const result = await item('importFile').click();
      expect(result.success).to.be.false;
      expect(fake.dialog.shown).to.have.lengthOf(1);
      expect(fake.dialog.shown[0]).to.include({ type: 'error', title: 'הייבוא נכשל' });
      expect(fake.dialog.shown[0].detail).to.include('במצב פיתוח');
      expect(stateUpdates(fake.windows[0]).pop().error).to.deep.equal({ action: 'import', message: fake.dialog.shown[0].detail });
    });

    it('should open the data folder', async function() {
      await item('openDataFolder').click();
      expect(fake.shell.openedPaths).to.deep.equal([serverManager.getPaths().dataPath]);
      expect(fs.existsSync(serverManager.getPaths().dataPath)).to.be.true;
    });

    it('should zoom the setup page, or the wiki while it is shown', async function() {
      const [window] = fake.windows;
      await item('zoomIn').click();
      expect(window.webContents.zoomLevel).to.be.above(0);
      await item('zoomReset').click();
      expect(window.webContents.zoomLevel).to.equal(0);

      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      await invoke('start-servers');
      const view = window.shownView();
      await item('zoomOut').click();
      expect(view.webContents.zoomLevel).to.be.below(0);
      expect(window.webContents.zoomLevel).to.equal(0);
      await item('devTools').click();
      expect(view.webContents.devToolsToggled).to.equal(1);
    });
  });

  describe('The wiki', function() {
    let window;
    let phpPort;

    beforeEach(async function() {
      await loadMain();
      [window] = fake.windows;
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      ({ phpPort } = await invoke('start-servers'));
    });

    const view = () => window.shownView();

    it('should fill the window below the bar in its own locked-down view', function() {
      expect(view()).to.exist;
      expect(view().options.webPreferences).to.include({ nodeIntegration: false, contextIsolation: true, sandbox: true });
      expect(view().webContents.getURL()).to.equal(`http://127.0.0.1:${phpPort}/`);

      const [width, height] = window.getContentSize();
      expect(view().getBounds()).to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width, height: height - WIKI_BAR_HEIGHT });
    });

    it('should follow the size of the window', function() {
      window.contentSize = [900, 600];
      window.emit('resize');
      expect(view().getBounds()).to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width: 900, height: 600 - WIKI_BAR_HEIGHT });
    });

    it('should open addresses outside the wiki in the system browser', function() {
      const contents = view().webContents;
      const navigate = (url, event = 'will-navigate') => {
        let prevented = false;
        // The address comes with the event, as in current Electron
        contents.emit(event, { url, preventDefault: () => { prevented = true; } });
        return prevented;
      };

      expect(navigate(`http://127.0.0.1:${phpPort}/index.php?title=Test`)).to.be.false;
      expect(navigate(`http://localhost:${phpPort}/index.php`)).to.be.false;
      expect(navigate('https://www.hamichlol.org.il/')).to.be.true;
      expect(navigate(`http://127.0.0.1:${phpPort + 1}/`)).to.be.true;
      expect(navigate('file:///etc/passwd')).to.be.true;
      expect(navigate('javascript:alert(1)')).to.be.true;
      // Redirects are held to the same rule
      expect(navigate(`http://127.0.0.1:${phpPort}/index.php?title=Moved`, 'will-redirect')).to.be.false;
      expect(navigate('file:///etc/hosts', 'will-redirect')).to.be.true;

      // Only web addresses are handed to the system
      expect(fake.shell.opened).to.deep.equal(['https://www.hamichlol.org.il/', `http://127.0.0.1:${phpPort + 1}/`]);
    });

    it('should never open new windows', function() {
      const contents = view().webContents;
      expect(contents.windowOpenHandler({ url: 'https://example.org/' })).to.deep.equal({ action: 'deny' });
      expect(fake.shell.opened).to.deep.equal(['https://example.org/']);

      // A wiki page that asks for a new window opens in the view instead
      const internal = `http://127.0.0.1:${phpPort}/index.php?title=Other`;
      expect(contents.windowOpenHandler({ url: internal })).to.deep.equal({ action: 'deny' });
      expect(contents.getURL()).to.equal(internal);
      expect(fake.windows).to.have.lengthOf(1);
    });

    it('should refuse every permission request of the wiki', function() {
      let granted = null;
      view().webContents.permissionHandler(view().webContents, 'media', allowed => { granted = allowed; });
      expect(granted).to.be.false;
    });

    it('should refuse service workers in the wiki\'s session, and remove stored ones, before the first page', function() {
      const contents = view().webContents;
      // Set once (Electron keeps one listener per session: nothing else of
      // the app sets one there), before any load
      expect(contents.beforeSendHeaders).to.be.a('function');
      expect(contents.beforeSendHeadersSet).to.equal(1);
      expect(contents.beforeSendHeadersLoadsBefore).to.equal(0);
      expect(contents.loads.length).to.be.above(0);
      expect(contents.cleared).to.deep.equal([{ storages: ['serviceworkers', 'cachestorage'], loadsBefore: 0 }]);
      let answer = null;
      contents.beforeSendHeaders({ requestHeaders: { 'Service-Worker': 'script' } }, value => { answer = value; });
      expect(answer).to.deep.equal({ cancel: true });
      // The permission handler of the session is still there
      expect(contents.permissionHandler).to.be.a('function');
    });

    it('should show a Hebrew error page when the wiki cannot be loaded', function() {
      const contents = view().webContents;
      contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', contents.getURL(), true);

      expect(contents.getURL()).to.match(/^data:text\/html/);
      const page = decodeURIComponent(contents.getURL().split(',').slice(1).join(','));
      expect(page).to.include('לא ניתן לטעון את הוויקי');
      expect(page).to.include(`http://127.0.0.1:${phpPort}/`);
    });

    it('should navigate from the bar', async function() {
      const contents = view().webContents;
      contents.loadURL(`http://127.0.0.1:${phpPort}/index.php?title=Other`);

      const afterBack = await invoke('wiki-navigate', 'back');
      expect(contents.getURL()).to.equal(`http://127.0.0.1:${phpPort}/`);
      expect(afterBack).to.include({ shown: true, canGoBack: false, canGoForward: true });

      await invoke('wiki-navigate', 'external');
      expect(fake.shell.opened).to.deep.equal([`http://127.0.0.1:${phpPort}/`]);

      await invoke('wiki-navigate', 'nonsense');
      await invoke('wiki-navigate', 'home');
      expect(contents.getURL()).to.equal(`http://127.0.0.1:${phpPort}/`);
    });

    it('should show the title of the wiki page in the window title', function() {
      view().webContents.title = 'עמוד ראשי';
      view().webContents.emit('page-title-updated');
      expect(window.getTitle()).to.equal('עמוד ראשי – המכלול אופליין');
    });

    it('should remove the wiki once the servers are stopped', async function() {
      const { webContents } = view();
      await invoke('stop-servers');

      expect(view()).to.be.null;
      expect(webContents.closed).to.be.true;
      expect(window.getTitle()).to.equal('המכלול אופליין');
    });

    it('should notice servers that stop by themselves', async function() {
      const { webContents } = view();

      // As if the servers had died: they stop without the app asking
      await serverManager.stopServers();
      serverManager.events.emit('change');

      expect(view()).to.be.null;
      expect(webContents.closed).to.be.true;
      const state = stateUpdates(window).pop();
      expect(state).to.include({ running: false, wikiShown: false });
      expect(state.error).to.include({ action: 'crash' });
      expect(findItem(fake.menu.current, 'start').enabled).to.be.true;
      expect((await invoke('get-status')).error).to.include({ action: 'crash' });

      // Starting again clears the error
      await invoke('start-servers');
      expect((await invoke('get-status')).error).to.be.null;
    });

    // A stop that fails before the servers are down, as when a server process
    // survives being killed: the servers keep running, with the wiki shown
    async function failNextStop(action, message) {
      const { stopServers } = serverManager;
      serverManager.stopServers = async () => {
        serverManager.stopServers = stopServers;
        throw new Error(message);
      };
      try {
        return await invoke(action);
      } finally {
        serverManager.stopServers = stopServers;
      }
    }

    for (const action of ['stop', 'restart']) {
      it(`should report a failed ${action} while the servers keep running`, async function() {
        const result = await failNextStop(`${action}-servers`, 'PHP did not exit');

        expect(result).to.deep.equal({ success: false, error: 'PHP did not exit' });
        expect(view()).to.exist;
        const state = stateUpdates(window).pop();
        expect(state).to.include({ running: true, busy: null, wikiShown: true });
        expect(state.error).to.deep.equal({ action, message: 'PHP did not exit' });
        expect(findItem(fake.menu.current, 'stop').enabled).to.be.true;
        expect((await invoke('get-status')).error).to.deep.equal({ action, message: 'PHP did not exit' });

        // Not a crash: the servers are still running, and the next stop clears the error
        expect(await invoke('stop-servers')).to.deep.equal({ success: true });
        expect(stateUpdates(window).pop()).to.include({ running: false, error: null, wikiShown: false });
        expect(view()).to.be.null;
      });
    }

    it('should show the wiki again in a window that is opened again', async function() {
      const first = view();
      window.close();
      // The closed window's page is freed
      expect(first.webContents.closed).to.be.true;
      fake.app.emit('activate');
      const [, second] = fake.windows;

      second.webContents.emit('did-finish-load');
      expect(second.shownView()).to.exist;
      expect(second.shownView()).to.not.equal(first);
      // Loaded once its session is guarded (service workers)
      await delay(0);
      expect(second.shownView().webContents.getURL()).to.equal(`http://127.0.0.1:${phpPort}/`);
    });
  });

  // Dev mode simulates the upgrade (it only rewrites the version), so what is
  // checked here is the wiring: IPC, menu, state and the restart of the servers
  describe('Upgrading MediaWiki', function() {
    const { DOWNLOADS } = require('../src/versions');
    const item = id => findItem(fake.menu.current, id);
    const setVersion = version => {
      const file = path.join(serverManager.getPaths().mediaWikiPath, 'includes', 'Defines.php');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `<?php\ndefine( 'MW_VERSION', '${version}' );\n`);
    };

    beforeEach(async function() {
      await loadMain();
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
    });

    it('should offer nothing while the wiki is up to date', async function() {
      expect((await invoke('get-status')).upgrade).to.be.null;
      expect(item('upgrade').enabled).to.be.false;
    });

    it('should upgrade an older wiki from the page and report it in the state', async function() {
      setVersion('1.43.11');
      expect((await invoke('get-status')).upgrade).to.deep.equal({ from: '1.43.11', to: DOWNLOADS.mediawiki.version });

      const before = stateUpdates(fake.windows[0]).length;
      expect(await invoke('upgrade-mediawiki')).to.deep.equal({ success: true });

      const updates = stateUpdates(fake.windows[0]).slice(before);
      expect(updates[0]).to.include({ busy: 'upgrade' });
      expect(updates.pop()).to.include({ busy: null, error: null, upgrade: null });
      expect((await invoke('get-status')).tools.mediawiki.version).to.equal(DOWNLOADS.mediawiki.version);
    });

    it('should upgrade from the menu while the wiki is shown, and show it again afterwards', async function() {
      setVersion('1.43.11');
      await invoke('start-servers');
      expect(item('upgrade').enabled).to.be.true;

      await item('upgrade').click();

      const state = await invoke('get-status');
      expect(state).to.include({ running: true, wikiShown: true, upgrade: null, error: null });
      expect(item('upgrade').enabled).to.be.false;
    });

    it('should report a refused upgrade as the error of the upgrade', async function() {
      setVersion('9.0.0');

      const result = await invoke('upgrade-mediawiki');

      expect(result.success).to.be.false;
      expect(result.error).to.include('שדרוג לאחור');
      expect((await invoke('get-status')).error).to.deep.equal({ action: 'upgrade', message: result.error });
    });
  });

  describe('An upgrade cut off by a crash', function() {
    it('should be undone at start-up, and the page told so', async function() {
      process.env.DEV_MODE = 'false';
      const dataDir = path.join(tempDir, 'userData', 'data');
      fs.mkdirSync(path.join(dataDir, 'mediawiki.upgrade-new'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'mediawiki-upgrade.json'), JSON.stringify({ from: '1.43.11', to: '1.46.2', phase: 'prepare' }));

      await loadMain();

      expect(fs.existsSync(path.join(dataDir, 'mediawiki.upgrade-new'))).to.be.false;
      expect(fs.existsSync(path.join(dataDir, 'mediawiki-upgrade.json'))).to.be.false;
      const { error } = await invoke('get-status');
      expect(error.action).to.equal('upgrade');
      expect(error.message).to.include('1.43.11').and.to.include('הופסק');
    });
  });

  describe('A failed update of the wiki settings', function() {
    const wikiSettings = require('../src/wiki-settings');
    const item = id => findItem(fake.menu.current, id);
    // As syncWikiSettings records it; dev mode never runs the update itself
    const recordFailure = () => wikiSettings.writeSchemaFailure(
      serverManager.getPaths().mediaWikiPath, 'abc', 'update.php failed: table mw_fake is broken');

    it('should report blocked sync in the state, not as a failed start, and offer to try again', async function() {
      await loadMain();
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      recordFailure();

      expect(await invoke('start-servers')).to.include({ success: true });

      const state = await invoke('get-status');
      expect(state).to.include({ running: true, wikiShown: true, error: null });
      expect(state.syncBlocked).to.include({ reason: 'settings-update-failed', details: 'update.php failed: table mw_fake is broken' });
      expect(state.syncBlocked.message).to.include('הסנכרון עם אתר המכלול חסום');
      expect(item('retrySettings').enabled).to.be.true;

      const before = stateUpdates(fake.windows[0]).length;
      expect(await invoke('retry-settings-update')).to.include({ success: true });

      const updates = stateUpdates(fake.windows[0]).slice(before);
      expect(updates[0]).to.include({ busy: 'retrySettings' });
      expect(updates.pop()).to.include({ busy: null, error: null, running: true, syncBlocked: null });
      expect(item('retrySettings')).to.be.null;
    });

    it('should be undone at start-up when a crash cut it off', async function() {
      process.env.DEV_MODE = 'false';
      const dataDir = path.join(tempDir, 'userData', 'data');
      fs.mkdirSync(path.join(dataDir, 'database.settings-backup.partial'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'wiki-settings-update.json'), JSON.stringify({ settings: 'abc', phase: 'prepare', previous: {} }));

      await loadMain();

      expect(fs.existsSync(path.join(dataDir, 'database.settings-backup.partial'))).to.be.false;
      expect(fs.existsSync(path.join(dataDir, 'wiki-settings-update.json'))).to.be.false;
      expect((await invoke('get-status')).error).to.be.null;
    });

    it('should report at start-up a journal it cannot act on', async function() {
      process.env.DEV_MODE = 'false';
      const dataDir = path.join(tempDir, 'userData', 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'wiki-settings-update.json'), '{"phase": ');

      await loadMain();

      const { error } = await invoke('get-status');
      expect(error.action).to.equal('settings');
      expect(error.message).to.include('פגום');
    });
  });

  describe('Checking the administrator account', function() {
    beforeEach(() => loadMain());

    it('should report every password rule to the page', async function() {
      const result = await invoke('check-admin-credentials', { adminUser: 'admin', adminPassword: 'short' });

      expect(result.usernameError).to.be.null;
      expect(result.canonicalUsername).to.equal('Admin');
      expect(result.passwordError).to.include('10');
      const rules = Object.fromEntries(result.passwordRules.map(rule => [rule.id, rule]));
      expect(rules.minLength.ok).to.be.false;
      expect(rules.notInUsername.ok).to.be.true;
      expect(JSON.parse(JSON.stringify(result))).to.deep.equal(result);
    });

    it('should use the common password list of the downloaded MediaWiki', async function() {
      const before = await invoke('check-admin-credentials', { adminUser: 'admin', adminPassword: '1234567890' });
      expect(before.passwordRules.find(rule => rule.id === 'notCommon').skipped).to.be.true;

      await invoke('download-servers');
      const after = await invoke('check-admin-credentials', { adminUser: 'admin', adminPassword: '1234567890' });
      expect(after.passwordRules.find(rule => rule.id === 'notCommon')).to.include({ ok: false, skipped: false });
      expect(after.passwordError).to.include('נפוצות');
    });

    it('should report a bad user name', async function() {
      const result = await invoke('check-admin-credentials', { adminUser: 'ad|min', adminPassword: 'admin-password-123' });
      expect(result.usernameError).to.include('|');
      expect(result.canonicalUsername).to.be.null;
    });

    it('should cope with missing values', async function() {
      const result = await invoke('check-admin-credentials', undefined);
      expect(result.usernameError).to.be.a('string');
      expect(result.passwordError).to.be.a('string');
    });
  });

  describe('The screen of the local edits waiting to be uploaded', function() {
    const EXPERIMENTS = 'משתמש:מוטי בוט/ניסויים';
    const entry = (title, fields = {}) => ({
      title, ns: 0, pageId: 1, localRev: 101, localTimestamp: '2026-12-05T10:00:00Z', summary: '', base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
      baseUnknown: false, baseLocalRev: 100, status: 'pending', conflict: null, pageState: null, lastError: null, firstSeen: '2026-12-05T10:00:00Z', ...fields
    });
    const view = () => fake.views.find(item => item.webContents.getURL().endsWith('/outbox.html') && !item.webContents.isDestroyed());
    const panelView = () => fake.views.find(item => item.webContents.getURL().endsWith('/panel.html') && !item.webContents.isDestroyed());
    const wikiContents = () => fake.views.find(item => item.webContents.getURL().startsWith('http://127.0.0.1:') && !item.webContents.isDestroyed()).webContents;
    const answerDialogs = response => {
      fake.dialog.showMessageBox = (...args) => {
        fake.dialog.shown.push(args[args.length - 1]);
        return Promise.resolve({ response });
      };
    };
    // Logged in to the site, as far as main.js can tell; and outbox.upload
    // replaced by `upload` (main.js loaded these copies)
    let uploads;
    function loggedInWith(upload = async () => []) {
      const account = require('../src/sync/account');
      const outbox = require('../src/sync/outbox');
      const status = account.getStatus;
      account.getStatus = () => ({ ...status(), loggedIn: true, username: 'מוטי בוט' });
      uploads = [];
      outbox.upload = async (items, options) => {
        uploads.push(items);
        return upload(items, options);
      };
    }

    beforeEach(async function() {
      await loadMain();
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      await invoke('start-servers');
      const syncState = require('../src/sync/state');
      syncState.writeOutbox(serverManager.getPaths().dataPath, {
        entries: {
          'ירושלים': entry('ירושלים'),
          [EXPERIMENTS]: entry(EXPERIMENTS, { pageId: 3, localRev: 301 }),
          'בהתנגשות': entry('בהתנגשות', { pageId: 5, status: 'conflict', conflict: 'changedOnSite' })
        },
        anchors: {}
      });
      findItem(fake.menu.current, 'outbox').click();
    });

    it('should lay the screen over the whole window below the bar, and close the notifications panel', async function() {
      expect(view()).to.not.be.undefined;
      const [width, height] = fake.windows[0].getContentSize();
      expect(view().getBounds()).to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width, height: height - WIKI_BAR_HEIGHT });
      const children = fake.windows[0].contentView.children;
      expect(children[children.length - 1]).to.equal(view());

      // The other way round, and back
      await invoke('show-notifications', 'alert');
      expect(view()).to.be.undefined;
      expect(panelView()).to.not.be.undefined;
      findItem(fake.menu.current, 'outbox').click();
      expect(view()).to.not.be.undefined;
      expect(panelView()).to.be.undefined;
      // Its own button, or the menu item again
      await invoke('hide-outbox');
      expect(view()).to.be.undefined;
      findItem(fake.menu.current, 'outbox').click();
      findItem(fake.menu.current, 'outbox').click();
      expect(view()).to.be.undefined;
      expect(fake.handlers).to.not.have.property('show-outbox');
    });

    it('should say the list may be old until the scan that runs as the screen opens ends', async function() {
      const outbox = require('../src/sync/outbox');
      await invoke('hide-outbox');
      const scans = [];
      outbox.scan = () => new Promise((resolve, reject) => scans.push({ resolve, reject }));
      findItem(fake.menu.current, 'outbox').click();
      expect(scans).to.have.lengthOf(1);
      expect(await invoke('outbox-state')).to.include({ opening: true });
      scans[0].resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(await invoke('outbox-state')).to.include({ opening: false });
      const sent = view().webContents.sent.filter(([channel]) => channel === 'outbox-state');
      expect(sent.pop()[1]).to.include({ opening: false });

      // A scan that fails ends it too; and one of an earlier opening does not
      // end the opening after it
      await invoke('hide-outbox');
      findItem(fake.menu.current, 'outbox').click();
      await invoke('hide-outbox');
      findItem(fake.menu.current, 'outbox').click();
      expect(scans).to.have.lengthOf(3);
      scans[1].resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(await invoke('outbox-state')).to.include({ opening: true });
      const logged = console.error;
      console.error = () => {};
      try {
        scans[2].reject(new Error('broken'));
        await new Promise(resolve => setImmediate(resolve));
      } finally {
        console.error = logged;
      }
      expect(await invoke('outbox-state')).to.include({ opening: false });
    });

    it('should give the screen no Node.js, only the channels of its preload', function() {
      const preferences = view().options.webPreferences;
      expect(preferences).to.include({ nodeIntegration: false, contextIsolation: true, sandbox: true });
      expect(preferences.preload).to.equal(path.join(__dirname, '..', 'src', 'outbox-preload.js'));
      expect(fs.existsSync(preferences.preload)).to.be.true;
      // The notifications panel keeps what it had
      expect(panelView()).to.be.undefined;
    });

    it('should keep its page: nothing opens from it, and it does not navigate away', function() {
      const contents = view().webContents;
      expect(contents.windowOpenHandler({ url: 'https://evil.example/' })).to.deep.equal({ action: 'deny' });
      let prevented = false;
      contents.emit('will-navigate', { url: 'https://evil.example/', preventDefault: () => { prevented = true; } });
      expect(prevented).to.be.true;
      expect(contents.getURL()).to.match(/outbox\.html$/);
    });

    it('should take requests on its channels from its own page alone', async function() {
      const strangers = [fake.windows[0].webContents, wikiContents(), new FakeWebContents({}), undefined];
      for (const channel of ['hide-outbox', 'outbox-state', 'outbox-scan', 'outbox-describe', 'outbox-upload', 'outbox-discard', 'outbox-refresh', 'outbox-refresh-diff', 'outbox-refresh-dismiss', 'outbox-resolve', 'outbox-copy', 'outbox-open-site', 'outbox-login']) {
        for (const sender of strangers) {
          const error = await Promise.resolve().then(() => fake.handlers[channel]({ sender }, 'בהתנגשות')).then(() => null, e => e);
          expect(error, channel).to.be.an('error');
        }
      }
      // And the notifications' channels from the app's pages (the page, the panel) alone
      for (const channel of ['show-notifications', 'hide-notifications', 'panel-state', 'notifications-check', 'notifications-mark-all-read', 'notifications-open', 'notifications-state']) {
        for (const sender of [view().webContents, wikiContents()]) {
          const error = await Promise.resolve().then(() => fake.handlers[channel]({ sender }, 'alert')).then(() => null, e => e);
          expect(error, channel).to.be.an('error');
        }
      }
      expect(view()).to.not.be.undefined;
      expect(fake.dialog.shown).to.deep.equal([]);
      expect(fake.shell.opened).to.deep.equal([]);
      // Its own page is answered
      expect((await invoke('outbox-state')).status.entries).to.have.lengthOf(3);
    });

    it('should give the screen the edits, and say why nothing can be uploaded now', async function() {
      const state = await invoke('outbox-state');
      expect(state.status.entries.map(item => item.title)).to.have.members(['ירושלים', EXPERIMENTS, 'בהתנגשות']);
      expect(state.status.restricted).to.be.true;
      expect(state.status.entries.find(item => item.title === 'ירושלים')).to.include({ uploadable: true, allowed: false });
      expect(state.status.entries.find(item => item.title === EXPERIMENTS)).to.include({ uploadable: true, allowed: true });
      expect(state.status.entries.find(item => item.title === 'בהתנגשות')).to.include({ uploadable: false });
      expect(state.blocked.message).to.include('במצב פיתוח');
      expect(state).to.include({ uploading: false, username: null });
      expect(JSON.parse(JSON.stringify(state))).to.deep.equal(state);
      // Sent to the screen with every update while it is open
      const sent = view().webContents.sent.filter(([channel]) => channel === 'outbox-state');
      expect(sent.length).to.be.at.least(1);
    });

    it('should refuse titles that are not of edits in the list, without asking or opening anything', async function() {
      for (const value of [undefined, null, 7, ['ירושלים'], { title: 'ירושלים' }, 'לא קיים', 'x'.repeat(2000)]) {
        for (const channel of ['outbox-describe', 'outbox-copy', 'outbox-open-site', 'outbox-discard']) {
          const answer = await invoke(channel, value);
          expect(answer, `${channel} ${JSON.stringify(value)}`).to.include({ success: false });
        }
      }
      loggedInWith();
      const chosen = (title, localRev) => ({ title, localRev });
      for (const value of [undefined, 'ירושלים', [], [7], [EXPERIMENTS], [[EXPERIMENTS, 301]], [chosen('לא קיים', 1)], [chosen('בהתנגשות', 101)],
        [chosen('ירושלים', 101)], [chosen(EXPERIMENTS, '301')], [chosen(EXPERIMENTS, 301), chosen('בהתנגשות', 101)], Array(501).fill(chosen(EXPERIMENTS, 301))]) {
        expect(await invoke('outbox-upload', value), JSON.stringify(value)).to.include({ success: false });
      }
      // Not the revision chosen: edited again since
      const changed = await invoke('outbox-upload', [chosen(EXPERIMENTS, 300)]);
      expect(changed).to.include({ success: false });
      expect(changed.error).to.include('השתנתה מאז שנבחרה');
      expect(uploads).to.deep.equal([]);
      expect(fake.dialog.shown).to.deep.equal([]);
      expect(fake.shell.opened).to.deep.equal([]);
      expect(fake.clipboard.written).to.deep.equal([]);
    });

    it('should take no arguments on the channels that have none', async function() {
      expect(await invoke('outbox-scan', { evil: true }, 'x')).to.deep.equal({ success: true });
      const account = require('../src/sync/account');
      let asked = 0;
      account.login = async (...args) => {
        asked += 1;
        expect(args).to.deep.equal([]);
        throw Object.assign(new Error('בוטל'), { cancelled: true });
      };
      expect(await invoke('outbox-login', 'https://evil.example/')).to.include({ success: false, cancelled: true });
      expect(asked).to.equal(1);
      expect(fake.shell.opened).to.deep.equal([]);
    });

    it('should not upload while logged out, nor without the user\'s answer', async function() {
      // Logged out: refused before anything is asked
      expect(await invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 301 }])).to.include({ success: false });
      expect(fake.dialog.shown).to.deep.equal([]);

      loggedInWith();
      answerDialogs(1);
      expect(await invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 301 }])).to.deep.equal({ success: false, cancelled: true });
      expect(uploads).to.deep.equal([]);
      expect((await invoke('outbox-state')).uploading).to.be.false;
      expect(fake.dialog.shown[0]).to.include({ title: 'העלאה לאתר המכלול', message: 'להעלות עריכה אחת לאתר המכלול?' });
      expect(fake.dialog.shown[0].detail).to.include('מוטי בוט').and.to.include(EXPERIMENTS);
    });

    it('should upload exactly the revisions confirmed, one request at a time, and keep their results', async function() {
      let finish;
      loggedInWith((items, { onProgress }) => new Promise(resolve => {
        onProgress({ title: EXPERIMENTS, result: 'sending' });
        finish = () => {
          const result = { title: EXPERIMENTS, result: 'uploaded', siteRev: 7001 };
          onProgress(result);
          resolve([result]);
        };
      }));
      let answer;
      const asked = new Promise(resolve => {
        fake.dialog.showMessageBox = (...args) => {
          fake.dialog.shown.push(args[args.length - 1]);
          resolve();
          return new Promise(done => { answer = done; });
        };
      });
      const first = invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 301 }, { title: EXPERIMENTS, localRev: 301 }]);
      await asked;
      // While the first is asked about, a second one is refused, not asked
      expect((await invoke('outbox-state')).uploading).to.be.true;
      expect(await invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 301 }])).to.include({ success: false, error: 'העלאה אחרת עדיין מתבצעת' });
      expect(fake.dialog.shown).to.have.lengthOf(1);
      answer({ response: 0 });
      for (let i = 0; i < 50 && !finish; i++) {
        await delay(10);
      }
      expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 301 }]]);
      expect((await invoke('outbox-state')).results).to.deep.equal({ [EXPERIMENTS]: { title: EXPERIMENTS, result: 'sending' } });
      finish();
      expect(await first).to.deep.equal({ success: true, results: [{ title: EXPERIMENTS, result: 'uploaded', siteRev: 7001 }] });
      const state = await invoke('outbox-state');
      expect(state).to.include({ uploading: false, error: null });
      expect(state.results[EXPERIMENTS]).to.include({ result: 'uploaded' });
    });

    it('should say why an upload did not start, and let another one start', async function() {
      loggedInWith(async () => {
        throw new Error('השרתים אינם פועלים');
      });
      answerDialogs(0);
      expect(await invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 301 }])).to.deep.equal({ success: false, error: 'השרתים אינם פועלים' });
      expect(await invoke('outbox-state')).to.include({ uploading: false, error: 'השרתים אינם פועלים' });
      expect(await invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 301 }])).to.include({ success: false, error: 'השרתים אינם פועלים' });
      expect(uploads).to.have.lengthOf(2);
    });

    it('should list the merged uploads kept from before, import one again as asked, and show or drop one done', async function() {
      const syncState = require('../src/sync/state');
      const dataPath = serverManager.getPaths().dataPath;
      const record = (title, extra) => ({ title, pageId: 3, localRev: 301, siteRev: 7002, otherChange: true, warning: null, status: 'pending', error: 'אין חיבור', importedLocalRev: null, at: '2026-12-07T10:00:00Z', ...extra });
      const kept = syncState.readOutbox(dataPath);
      kept.refreshes = { [EXPERIMENTS]: record(EXPERIMENTS), 'ירושלים': record('ירושלים', { status: 'done', error: null, importedLocalRev: 900 }) };
      syncState.writeOutbox(dataPath, kept);
      const outbox = require('../src/sync/outbox');
      // Kept from the app's last run: on the screen's state
      let state = await invoke('outbox-state');
      expect(state.status.refreshes.map(item => [item.title, item.status])).to.have.deep.members([[EXPERIMENTS, 'pending'], ['ירושלים', 'done']]);

      // Tried again by itself as the screen opens, once logged in (once)
      const retried = [];
      outbox.retryRefreshes = async () => {
        retried.push('retry');
        return [];
      };
      await invoke('hide-outbox');
      findItem(fake.menu.current, 'outbox').click();
      expect(retried).to.deep.equal([]);
      await invoke('hide-outbox');
      loggedInWith();
      findItem(fake.menu.current, 'outbox').click();
      expect(retried).to.deep.equal(['retry']);

      const asked = [];
      let outcome = { status: 'pending', error: 'עדיין אין חיבור' };
      outbox.refreshPages = async titles => {
        asked.push(titles);
        return [{ title: titles[0], ...outcome }];
      };
      // Not a page waiting to be imported
      for (const value of [undefined, null, 7, ['x'], 'ירושלים', 'לא קיים', '__proto__', 'constructor']) {
        expect(await invoke('outbox-refresh', value), JSON.stringify(value)).to.include({ success: false });
      }
      expect(asked).to.deep.equal([]);
      expect(await invoke('outbox-refresh', EXPERIMENTS)).to.deep.equal({ success: false, status: 'pending', error: 'עדיין אין חיבור' });
      outcome = { status: 'done', error: null };
      expect(await invoke('outbox-refresh', EXPERIMENTS)).to.deep.equal({ success: true });
      expect(asked).to.deep.equal([[EXPERIMENTS], [EXPERIMENTS]]);

      // What the site has: only for a page imported again
      outbox.describeRefresh = async title => ({ kind: 'diff', html: `<table>${title}</table>` });
      expect(await invoke('outbox-refresh-diff', EXPERIMENTS)).to.include({ success: false });
      expect(await invoke('outbox-refresh-diff', 'ירושלים')).to.deep.equal({ success: true, kind: 'diff', html: '<table>ירושלים</table>' });
      // Taken off the list: not one still waiting
      expect(await invoke('outbox-refresh-dismiss', EXPERIMENTS)).to.include({ success: false });
      expect(await invoke('outbox-refresh-dismiss', '__proto__')).to.include({ success: false });
      expect(await invoke('outbox-refresh-dismiss', 'ירושלים')).to.deep.equal({ success: true });
      state = await invoke('outbox-state');
      expect(state.status.refreshes.map(item => item.title)).to.deep.equal([EXPERIMENTS]);
    });

    // The guidance in the bar (main.js)
    const MERGE_NOTICE = 'פתרון התנגשות בוויקי המקומי. מה לעשות, ומה עושה כל אחד משני כפתורי השמירה, כתוב בראש הדף';
    const OVERWRITE_NOTICE = 'לא ידוע על איזו גרסה נעשתה העריכה, ולכן שמירה תחליף את הטקסט שבאתר בטקסט שבטופס. פרטים בראש הדף';
    // The fields of the last form posted to the wiki
    const postedFields = contents => {
      const load = contents.loads.filter(item => item.options && item.options.postData).pop();
      return Object.fromEntries(new URLSearchParams(Buffer.from(load.options.postData[0].bytes).toString('utf8')));
    };
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve));
      }
    };

    it('should resolve a conflict in the wiki\'s own edit page: a save attempt with the user\'s token, the screen closed, the guidance in the bar', async function() {
      const outbox = require('../src/sync/outbox');
      const prepared = [];
      outbox.prepareResolution = async title => {
        prepared.push(title);
        expect((await invoke('outbox-state')).resolving).to.equal(title);
        return { title, text: 'הטקסט שלי & עוד=דבר', summary: 'תקציר', editRevId: 100, againstCurrent: false };
      };
      const scans = [];
      outbox.scan = async () => {
        scans.push('scan');
      };
      // Only a conflict that can be resolved so, of the list
      for (const value of [undefined, null, 7, ['בהתנגשות'], 'לא קיים', '__proto__', 'ירושלים']) {
        expect(await invoke('outbox-resolve', value), JSON.stringify(value)).to.include({ success: false });
      }
      expect(prepared).to.deep.equal([]);

      const window = fake.windows[0];
      const sentBefore = window.sent.length;
      const logged = [];
      const { error, log } = console;
      console.error = (...args) => logged.push(args.join(' '));
      console.log = (...args) => logged.push(args.join(' '));
      try {
        expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
      } finally {
        Object.assign(console, { error, log });
      }
      expect(prepared).to.deep.equal(['בהתנגשות']);
      // The screen is closed, the wiki shows the edit page, sent as a form
      expect(view()).to.be.undefined;
      const contents = wikiContents();
      const load = contents.loads[contents.loads.length - 1];
      const port = new URL(load.url).port;
      expect(load.url).to.equal(`http://127.0.0.1:${port}/index.php?title=${encodeURIComponent('בהתנגשות').replace(/%20/g, '+')}&action=submit`);
      expect(load.url).to.not.include(encodeURIComponent('הטקסט שלי'));
      expect(load.options.extraHeaders).to.equal('Content-Type: application/x-www-form-urlencoded');
      // The edit token, from the local API, through the view's own session
      // (its cookies), never in an address the page shows, never logged
      const token = '0123456789abcdef0123456789abcdef+\\';
      expect(contents.fetches).to.have.lengthOf(1);
      const asked = new URL(contents.fetches[0].url);
      expect(`${asked.origin}${asked.pathname}`).to.equal(`http://127.0.0.1:${port}/api.php`);
      expect(Object.fromEntries(asked.searchParams)).to.deep.equal({ action: 'query', meta: 'tokens|siteinfo', siprop: 'general', type: 'csrf', format: 'json', formatversion: '2' });
      expect(contents.fetches[0].options).to.include({ credentials: 'include' });
      // Service workers stored before were removed once, before the wiki's
      // first page (none can be registered since: see wiki-view.test.js)
      expect(contents.cleared).to.deep.equal([{ storages: ['serviceworkers', 'cachestorage'], loadsBefore: 0 }]);
      // No page of the wiki alive when the form is posted: an empty page
      // first, left out of the history once the form is there
      expect(contents.loads.slice(-2).map(item => item.url)).to.deep.equal(['about:blank', load.url]);
      expect(contents.removedEntries).to.have.lengthOf(1);
      expect(contents.history).to.not.include('about:blank');
      expect(logged.join('\n')).to.not.include('0123456789abcdef');
      const fields = postedFields(contents);
      expect(fields.hamichlolNonce).to.match(/^[0-9a-f]{32}$/);
      // A save attempt: no "show changes"; the field that holds back a merge
      expect(fields).to.deep.equal({
        wpTextbox1: 'הטקסט שלי & עוד=דבר',
        wpSummary: 'תקציר',
        editRevId: '100',
        wpSave: '1',
        // VisualEditor kept off this form (HamichlolSettings.php)
        hamichlolResolve: '1',
        hamichlolResolveFirst: '1',
        wpEditToken: token,
        hamichlolNonce: fields.hamichlolNonce,
        wpUnicodeCheck: 'ℳ𝒲♥𝓊𝓃𝒾𝒸ℴ𝒹ℯ',
        wpUltimateParam: '1'
      });
      expect(Object.keys(fields).pop()).to.equal('wpUltimateParam');
      // The guidance, in the bar
      const notices = () => window.sent.slice(sentBefore).filter(([channel]) => channel === 'wiki-changed').map(([, info]) => info.notice);
      expect(notices().pop()).to.equal(MERGE_NOTICE);
      // The title of the page apart, after the guidance in the bar
      expect(window.sent.slice(sentBefore).filter(([channel]) => channel === 'wiki-changed').pop()[1].noticePage).to.equal('בהתנגשות');
      expect(await invoke('wiki-navigate', 'none')).to.include({ noticePage: 'בהתנגשות' }).and.to.have.property('notice');

      // The conflict screen comes back to the same page: still resolving
      contents.loadURL(`http://127.0.0.1:${port}/index.php?title=${encodeURIComponent('בהתנגשות')}&action=submit`);
      expect(notices().pop()).to.be.a('string');
      expect(scans).to.deep.equal([]);
      // Left (or saved: MediaWiki shows the page). The guidance goes, and a
      // scan looks at what became of the edit
      contents.loadURL(`http://127.0.0.1:${port}/index.php/${encodeURIComponent('בהתנגשות')}`);
      expect(notices().pop()).to.be.undefined;
      expect(scans).to.deep.equal(['scan']);
      // Still a conflict: left without saving, so the screen stays closed
      await settle();
      expect(view()).to.be.undefined;
    });

    it('should post the form unsaved when no edit token could be had, and show the changes when the wiki could not be asked', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 100, againstCurrent: false });
      outbox.scan = async () => {};
      const contents = wikiContents();
      contents.tokenAnswer = new Error('connection refused');
      const { error } = console;
      const logged = [];
      console.error = (...args) => logged.push(args.join(' '));
      try {
        expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
      } finally {
        console.error = error;
      }
      expect(logged.join('\n')).to.include('Could not ask the local wiki for an edit token');
      // Not known whether the hooks that hold a merge back are there: the
      // changes first, as without them
      expect(postedFields(contents)).to.include({ wpDiff: '1', hamichlolResolve: '1' }).and.not.to.have.any.keys('wpSave', 'hamichlolResolveFirst', 'wpEditToken');
      // The hooks there, no token: MediaWiki then shows the form back, saving
      // nothing (session_fail_preview)
      for (const answer of [{ query: { general: { hamichlolresolve: 3 }, tokens: {} } }, { query: { general: { hamichlolresolve: 3 }, tokens: { csrftoken: 'abc' } } }]) {
        contents.tokenAnswer = answer;
        await invoke('wiki-navigate', 'home');
        findItem(fake.menu.current, 'outbox').click();
        expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
        const fields = postedFields(contents);
        expect(fields, JSON.stringify(answer)).to.include({ wpSave: '1', hamichlolResolveFirst: '1' });
        expect(fields, JSON.stringify(answer)).to.not.have.property('wpEditToken');
      }
    });

    it('should show the changes first when the hooks that hold a merge back are not loaded (the app\'s settings switched off)', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 100, againstCurrent: false });
      outbox.scan = async () => {};
      const contents = wikiContents();
      const { error } = console;
      for (const general of [undefined, { sitename: 'המכלול' }, { hamichlolresolve: 2 }, { hamichlolresolve: '3' }]) {
        contents.tokenAnswer = { query: { tokens: { csrftoken: '0123456789abcdef0123456789abcdef+\\' }, general } };
        await invoke('wiki-navigate', 'home');
        findItem(fake.menu.current, 'outbox').click();
        console.error = () => {};
        try {
          expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
        } finally {
          console.error = error;
        }
        const fields = postedFields(contents);
        expect(fields, JSON.stringify(general)).to.include({ wpDiff: '1', hamichlolResolve: '1' });
        expect(fields, JSON.stringify(general)).to.not.have.any.keys('wpSave', 'hamichlolResolveFirst', 'wpEditToken');
      }
    });

    it('should show the changes, with no token, when saving overwrites the site\'s text', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 300, againstCurrent: true });
      outbox.scan = async () => {};
      const window = fake.windows[0];
      const sentBefore = window.sent.length;
      expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
      const contents = wikiContents();
      expect(contents.fetches).to.deep.equal([]);
      const fields = postedFields(contents);
      expect(fields).to.deep.equal({
        wpTextbox1: 'טקסט', wpSummary: '', editRevId: '300', wpDiff: '1', hamichlolResolve: 'overwrite', hamichlolNonce: fields.hamichlolNonce,
        wpUnicodeCheck: 'ℳ𝒲♥𝓊𝓃𝒾𝒸ℴ𝒹ℯ', wpUltimateParam: '1'
      });
      const notices = window.sent.slice(sentBefore).filter(([channel]) => channel === 'wiki-changed').map(([, info]) => info.notice);
      expect(notices.pop()).to.equal(OVERWRITE_NOTICE);
    });

    it('should end the resolution when the first post was saved and redirected to the page', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 100, againstCurrent: false });
      const scans = [];
      outbox.scan = async () => {
        scans.push('scan');
      };
      const contents = wikiContents();
      // As MediaWiki without the hook that holds a merge back: saved at once
      contents.answerPost = url => `${new URL(url).origin}/index.php/${encodeURIComponent('בהתנגשות')}`;
      const window = fake.windows[0];
      const sentBefore = window.sent.length;
      expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
      const notices = window.sent.slice(sentBefore).filter(([channel]) => channel === 'wiki-changed').map(([, info]) => info.notice);
      expect(notices.pop()).to.be.undefined;
      expect(scans).to.deep.equal(['scan']);
    });

    it('should end the resolution when the page leaves the form within the page (history.pushState)', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 100, againstCurrent: false });
      const scans = [];
      outbox.scan = async () => {
        scans.push('scan');
      };
      const window = fake.windows[0];
      const sentBefore = window.sent.length;
      expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
      const notices = () => window.sent.slice(sentBefore).filter(([channel]) => channel === 'wiki-changed').map(([, info]) => info.notice);
      expect(notices().pop()).to.be.a('string');
      const contents = wikiContents();
      const port = new URL(contents.url).port;
      // As VisualEditor goes to the page without a load
      contents.url = `http://127.0.0.1:${port}/index.php?title=${encodeURIComponent('בהתנגשות')}&veaction=edit`;
      contents.emit('did-navigate-in-page', {}, contents.url, true);
      expect(notices().pop()).to.be.undefined;
      expect(scans).to.deep.equal(['scan']);
    });

    it('should say in the bar that the page shows the site\'s text when it was put on top for the resolution', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 100, againstCurrent: false, siteCopy: true });
      outbox.scan = async () => {};
      const window = fake.windows[0];
      const sentBefore = window.sent.length;
      expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true });
      const notices = window.sent.slice(sentBefore).filter(([channel]) => channel === 'wiki-changed').map(([, info]) => info.notice);
      expect(notices.pop()).to.equal(`${MERGE_NOTICE}. הדף מציג כרגע את הגרסה שבאתר; העריכה שלך שמורה`);
    });

    describe('after the resolution: back to the screen, or "save and upload"', function() {
      const syncState = () => require('../src/sync/state');
      // The edit in the experiments page is a conflict; resolved, the scan
      // finds it waiting at a new revision (saved) or not (left)
      let saved;
      let outbox;
      let contents;
      let port;
      beforeEach(async function() {
        outbox = require('../src/sync/outbox');
        const dataPath = serverManager.getPaths().dataPath;
        const kept = syncState().readOutbox(dataPath);
        Object.assign(kept.entries[EXPERIMENTS], { status: 'conflict', conflict: 'changedOnSite' });
        syncState().writeOutbox(dataPath, kept);
        saved = false;
        outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 300, againstCurrent: false });
        outbox.scan = async () => {
          if (saved) {
            const now = syncState().readOutbox(dataPath);
            Object.assign(now.entries[EXPERIMENTS], { status: 'pending', conflict: null, localRev: 302, base: { rev: 7005, timestamp: '2026-12-06T09:00:00Z' } });
            syncState().writeOutbox(dataPath, now);
          }
        };
        contents = wikiContents();
        port = new URL(contents.url).port;
        loggedInWith(async (items, { onProgress }) => items.map(item => {
          const result = { title: item.title, result: 'uploaded', siteRev: 7006 };
          onProgress(result);
          return result;
        }));
        expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: true });
        expect(view()).to.be.undefined;
      });

      const nonce = () => postedFields(contents).hamichlolNonce;
      const pageUrl = (query = '') => `http://127.0.0.1:${port}/index.php?${new URLSearchParams({ title: EXPERIMENTS })}${query}`;
      // The screen again, as from the menu
      const reopen = async () => {
        if (view()) {
          await invoke('hide-outbox');
        }
        findItem(fake.menu.current, 'outbox').click();
      };
      // MediaWiki's redirect after a save (with the code when asked to
      // upload), of the request to `from` (by default the form posted to the
      // edit page)
      const formUrl = () => `http://127.0.0.1:${port}/index.php?${new URLSearchParams({ title: EXPERIMENTS, action: 'submit' })}`;
      const redirect = (url, isMainFrame = true, from = formUrl()) => {
        let prevented = false;
        if (isMainFrame) {
          contents.emit('did-start-navigation', { url: from, isMainFrame: true, isSameDocument: false });
        }
        contents.emit('will-redirect', { url, isMainFrame, preventDefault: () => { prevented = true; } });
        return prevented;
      };
      // Saved from the form: redirected to the page, with the code, the
      // revision the save made (302 by default) and the kind of the form saved
      // from ('merge' by default; none, as hooks of version 2), in the
      // parameter of "save and upload" (by default) or of "save"
      const saveWith = async (code, rev = 302, kind = 'merge', param = 'hamichlolUploaded') => {
        saved = true;
        const query = code === undefined ? '' : `&${param}=${code}${rev ? `.${rev}` : ''}${kind ? `-${kind}` : ''}`;
        if (redirect(pageUrl(query))) {
          await settle();
        } else {
          contents.loadURL(pageUrl(query));
        }
        await settle();
      };
      const NOT_UPLOADED = 'נשמר בוויקי המקומי, לא הועלה: ';
      const screenError = async () => (await invoke('outbox-state')).error;

      it('should open the screen again when the user saved, the edit chosen, and upload nothing', async function() {
        await saveWith();
        expect(view()).to.not.be.undefined;
        expect(uploads).to.deep.equal([]);
        expect(fake.dialog.shown).to.deep.equal([]);
        const state = await invoke('outbox-state');
        expect(state.status.entries.find(item => item.title === EXPERIMENTS)).to.include({ uploadable: true, localRev: 302 });
        expect(state.error).to.equal(null);
      });

      it('should not open the screen when the user left without saving', async function() {
        contents.loadURL(`http://127.0.0.1:${port}/index.php?title=${encodeURIComponent('עמוד ראשי')}`);
        await settle();
        expect(view()).to.be.undefined;
        expect(uploads).to.deep.equal([]);
      });

      // The app's question before an upload, as from the screen
      const UPLOAD_QUESTION = {
        type: 'question',
        title: 'העלאה לאתר המכלול',
        message: 'להעלות עריכה אחת לאתר המכלול?',
        detail: `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד.\n\n${EXPERIMENTS}`,
        buttons: ['העלה', 'ביטול'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      };

      it('should upload the edit saved with "save and upload" after the app\'s question, and show how it went', async function() {
        const code = nonce();
        const loadsBefore = contents.loads.length;
        await saveWith(code);
        // The address with the code was not followed: the page, without it
        expect(contents.loads.slice(loadsBefore).map(item => item.url)).to.deep.equal([pageUrl()]);
        expect(contents.history.join('\n')).to.not.include(code);
        // Asked first, as an upload from the screen (the planner's decision
        // after the review of 7e7bcb2)
        expect(fake.dialog.shown).to.deep.equal([UPLOAD_QUESTION]);
        expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
        expect(view()).to.not.be.undefined;
        await settle();
        const state = await invoke('outbox-state');
        expect(state.results).to.deep.equal({ [EXPERIMENTS]: { title: EXPERIMENTS, result: 'uploaded', siteRev: 7006 } });
        expect(state).to.include({ uploading: false, error: null });
      });

      it('should upload nothing when the question is declined, and leave the edit waiting on the screen', async function() {
        answerDialogs(1);
        await saveWith(nonce());
        expect(fake.dialog.shown).to.deep.equal([UPLOAD_QUESTION]);
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
        await settle();
        const state = await invoke('outbox-state');
        expect(state).to.include({ uploading: false, error: null, results: null });
        expect(state.status.entries.find(item => item.title === EXPERIMENTS)).to.include({ uploadable: true, localRev: 302 });
      });

      it('should say in the question that the site\'s text is replaced, after an overwrite', async function() {
        // Resolved again, its base not known
        contents.loadURL(pageUrl());
        await settle();
        await reopen();
        outbox.prepareResolution = async title => ({ title, text: 'טקסט', summary: '', editRevId: 300, againstCurrent: true });
        expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: true });
        fake.dialog.shown.length = 0;
        await saveWith(nonce());
        expect(fake.dialog.shown).to.deep.equal([{
          ...UPLOAD_QUESTION,
          detail: `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו.\n\n${EXPERIMENTS}`
        }]);
        expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
      });

      // The kind of the form saved from, as the wiki's hooks name it in the
      // address after the save: only adds to the question. After the form in
      // place of MediaWiki's conflict screen (and an overwrite), the site's
      // text is replaced; after TwoColConflict's screen, the rows not chosen
      // are not kept
      const OVERWRITES = `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו.\n\n${EXPERIMENTS}`;
      for (const [kind, detail] of [
        ['replace', OVERWRITES],
        ['overwrite', OVERWRITES],
        ['columns', `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט יעלה כפי שנשמר: שורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר.\n\n${EXPERIMENTS}`]
      ]) {
        it(`should say what the upload does to the site's text after a save from a form of the kind "${kind}"`, async function() {
          const loadsBefore = contents.loads.length;
          await saveWith(nonce(), 302, kind);
          // Not followed, nor kept: the page, without the parameter
          expect(contents.loads.slice(loadsBefore).map(item => item.url)).to.deep.equal([pageUrl()]);
          expect(fake.dialog.shown).to.deep.equal([{ ...UPLOAD_QUESTION, detail }]);
          expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
        });
      }

      it('should take no address after a save that names a kind the hooks never name', async function() {
        await saveWith(nonce(), 302, 'other');
        expect(fake.dialog.shown).to.deep.equal([]);
        expect(uploads).to.deep.equal([]);
        expect(contents.url).to.equal(pageUrl());
      });

      it('should take a save whose address names no kind (hooks of an earlier version) for an overwrite', async function() {
        await saveWith(nonce(), 302, null);
        expect(fake.dialog.shown).to.deep.equal([{ ...UPLOAD_QUESTION, detail: OVERWRITES }]);
        expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
      });

      it('should take no address with both parameters', async function() {
        const code = nonce();
        saved = true;
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302-merge&hamichlolSaved=${code}.302-merge`))).to.be.true;
        await settle();
        expect(uploads).to.deep.equal([]);
        expect(fake.dialog.shown).to.deep.equal([]);
        expect(contents.loads.pop().url).to.equal(pageUrl());
        // As a save with no address that counted: a kind not known
        expect(outbox.getStatus().entries.find(item => item.title === EXPERIMENTS)).to.include({ localRev: 302, resolvedKind: 'unknown' });
      });

      // Saved with "save" (not "save and upload"): nothing goes up, and the
      // kind is kept with the edit, so that the question of a later upload
      // from the screen (also after a restart) says what that of an upload
      // right after the save would have said
      const COLUMNS = `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט יעלה כפי שנשמר: שורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר.\n\n${EXPERIMENTS}`;
      const fromScreen = () => invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 302 }]);
      for (const [kind, detail] of [
        ['replace', OVERWRITES],
        ['overwrite', OVERWRITES],
        ['columns', COLUMNS],
        ['merge', UPLOAD_QUESTION.detail],
        [null, OVERWRITES]
      ]) {
        it(`should ask from the screen what an upload right after the save asks, after "save" from a form of the kind "${kind}"`, async function() {
          const loadsBefore = contents.loads.length;
          await saveWith(nonce(), 302, kind, 'hamichlolSaved');
          expect(contents.loads.slice(loadsBefore).map(item => item.url)).to.deep.equal([pageUrl()]);
          expect(fake.dialog.shown).to.deep.equal([]);
          expect(uploads).to.deep.equal([]);
          expect(view()).to.not.be.undefined;
          expect(await screenError()).to.equal(null);
          // Kept in the outbox's file, by the page
          const kept = syncState().readOutbox(serverManager.getPaths().dataPath).resolved['3'];
          expect(kept).to.deep.equal(kind === 'merge' ? undefined : { kind: kind || 'unknown' });
          expect(await fromScreen()).to.include({ success: true });
          expect(fake.dialog.shown).to.deep.equal([{ ...UPLOAD_QUESTION, detail }]);
          expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
        });
      }

      it('should take a save with no address that counted (no code) for an overwrite in the question from the screen', async function() {
        await saveWith();
        expect(fake.dialog.shown).to.deep.equal([]);
        expect(await fromScreen()).to.include({ success: true });
        expect(fake.dialog.shown).to.deep.equal([{ ...UPLOAD_QUESTION, detail: OVERWRITES }]);
      });

      // The kind stays with the edit until it is uploaded (the review of
      // 8e1103a): what is saved over it carries the text of that form on
      it('should keep the kind across a restart and a later edit of the page, which goes up over the site\'s text all the same', async function() {
        const dataPath = serverManager.getPaths().dataPath;
        await saveWith(nonce(), 302, 'replace', 'hamichlolSaved');
        // Kept in the file alone (getStatus reads it each time, as after a restart)
        expect(outbox.getStatus().entries.find(item => item.title === EXPERIMENTS)).to.include({ localRev: 302, resolvedKind: 'replace' });
        // A typo fixed in the page since: the same edit, on the same base
        const now = syncState().readOutbox(dataPath);
        now.entries[EXPERIMENTS].localRev = 303;
        syncState().writeOutbox(dataPath, now);
        expect(outbox.getStatus().entries.find(item => item.title === EXPERIMENTS)).to.include({ localRev: 303, resolvedKind: 'replace' });
        expect(await invoke('outbox-upload', [{ title: EXPERIMENTS, localRev: 303 }])).to.include({ success: true });
        expect(fake.dialog.shown).to.deep.equal([{ ...UPLOAD_QUESTION, detail: OVERWRITES }]);
      });

      it('should keep the kind when the page is moved', async function() {
        const dataPath = serverManager.getPaths().dataPath;
        const siteUrl = process.env.HAMICHLOL_SITE_URL;
        process.env.HAMICHLOL_SITE_URL = 'http://127.0.0.1:9';
        try {
          await saveWith(nonce(), 302, 'columns', 'hamichlolSaved');
          // Moved here: the edit under the new title, of the same page
          const now = syncState().readOutbox(dataPath);
          now.entries['ניסויים אחרים'] = { ...now.entries[EXPERIMENTS], title: 'ניסויים אחרים', localRev: 304 };
          delete now.entries[EXPERIMENTS];
          syncState().writeOutbox(dataPath, now);
          expect(await invoke('outbox-upload', [{ title: 'ניסויים אחרים', localRev: 304 }])).to.include({ success: true });
          expect(fake.dialog.shown[0].detail).to.equal(
            'העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט יעלה כפי שנשמר: שורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר.\n\nניסויים אחרים');
        } finally {
          if (siteUrl === undefined) {
            delete process.env.HAMICHLOL_SITE_URL;
          } else {
            process.env.HAMICHLOL_SITE_URL = siteUrl;
          }
        }
      });

      it('should keep the strongest kind of the edit\'s resolutions: a later one that merges takes nothing away', async function() {
        const dataPath = serverManager.getPaths().dataPath;
        await saveWith(nonce(), 302, 'replace', 'hamichlolSaved');
        // A conflict again (the site changed again), resolved by a merge
        saved = false;
        const now = syncState().readOutbox(dataPath);
        Object.assign(now.entries[EXPERIMENTS], { status: 'conflict', conflict: 'changedOnSite' });
        syncState().writeOutbox(dataPath, now);
        contents.loadURL(pageUrl());
        await settle();
        await reopen();
        expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: true });
        await saveWith(nonce(), 302, 'merge', 'hamichlolSaved');
        expect(outbox.getStatus().entries.find(item => item.title === EXPERIMENTS)).to.include({ resolvedKind: 'replace' });
        expect(syncState().readOutbox(dataPath).resolved).to.deep.equal({ 3: { kind: 'replace' } });
        // ... and one of TwoColConflict's screen keeps the stronger one too
        await outbox.recordResolution(EXPERIMENTS, 'columns');
        expect(syncState().readOutbox(dataPath).resolved).to.deep.equal({ 3: { kind: 'replace' } });
        await reopen();
        expect(await fromScreen()).to.include({ success: true });
        expect(fake.dialog.shown).to.deep.equal([{ ...UPLOAD_QUESTION, detail: OVERWRITES }]);
      });

      it('should name, in a question of several edits, which pages each sentence is about', async function() {
        const dataPath = serverManager.getPaths().dataPath;
        const siteUrl = process.env.HAMICHLOL_SITE_URL;
        // A site on this computer: any title may go up
        process.env.HAMICHLOL_SITE_URL = 'http://127.0.0.1:9';
        try {
          await saveWith(nonce(), 302, 'replace', 'hamichlolSaved');
          const now = syncState().readOutbox(dataPath);
          now.entries['חיפה'] = { ...now.entries[EXPERIMENTS], title: 'חיפה', pageId: 7, localRev: 401 };
          now.entries['עכו'] = { ...now.entries[EXPERIMENTS], title: 'עכו', pageId: 8, localRev: 501 };
          now.resolved['7'] = { kind: 'columns' };
          syncState().writeOutbox(dataPath, now);
          const chosen = [{ title: EXPERIMENTS, localRev: 302 }, { title: 'חיפה', localRev: 401 }, { title: 'עכו', localRev: 501 }];
          expect(await invoke('outbox-upload', chosen)).to.include({ success: true });
          expect(fake.dialog.shown).to.deep.equal([{
            ...UPLOAD_QUESTION,
            message: 'להעלות 3 עריכות לאתר המכלול?',
            detail: `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד.\n\n${EXPERIMENTS}\nחיפה\nעכו\n\n` +
              `בדפים האלה הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו:\n${EXPERIMENTS}\n\n` +
              'בדפים האלה הטקסט יעלה כפי שנשמר, ושורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר:\nחיפה'
          }]);
          expect(uploads).to.deep.equal([chosen]);

          // All with the same: said once, as of one edit
          fake.dialog.shown.length = 0;
          now.resolved['7'] = { kind: 'overwrite' };
          delete now.entries['עכו'];
          syncState().writeOutbox(dataPath, now);
          expect(await invoke('outbox-upload', chosen.slice(0, 2))).to.include({ success: true });
          expect(fake.dialog.shown[0].detail).to.equal(
            `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו.\n\n${EXPERIMENTS}\nחיפה`);
        } finally {
          if (siteUrl === undefined) {
            delete process.env.HAMICHLOL_SITE_URL;
          } else {
            process.env.HAMICHLOL_SITE_URL = siteUrl;
          }
        }
      });

      it('should upload only the revision that save made, and say so when the page is at another one', async function() {
        // The page edited again after the save (303 on top): nothing goes up
        await saveWith(nonce(), 301);
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
        expect(await screenError()).to.equal(`${NOT_UPLOADED}הגרסה האחרונה של הדף אינה הגרסה שנשמרה בטופס: הדף נערך שוב מאז`);
      });

      it('should say so when the save made no revision (the code alone)', async function() {
        await saveWith(nonce(), null);
        expect(uploads).to.deep.equal([]);
        expect(await screenError()).to.equal(`${NOT_UPLOADED}השמירה לא יצרה גרסה חדשה של הדף`);
      });

      it('should say so when the edit is still a conflict after the save, or the scan fails', async function() {
        const dataPath = serverManager.getPaths().dataPath;
        outbox.scan = async () => {
          const now = syncState().readOutbox(dataPath);
          Object.assign(now.entries[EXPERIMENTS], { status: 'conflict', conflict: 'changedOnSite', localRev: 302 });
          syncState().writeOutbox(dataPath, now);
        };
        await saveWith(nonce());
        expect(uploads).to.deep.equal([]);
        expect(await screenError()).to.equal(`${NOT_UPLOADED}העריכה עדיין בהתנגשות`);

        await reopen();
        expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: true });
        outbox.scan = async () => {
          throw new Error('sql.php נכשל');
        };
        const { error } = console;
        console.error = () => {};
        try {
          await saveWith(nonce());
        } finally {
          console.error = error;
        }
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
        expect(await screenError()).to.equal(`${NOT_UPLOADED}החיפוש של העריכות המקומיות נכשל (sql.php נכשל)`);
      });

      it('should take no code but the one of this resolution\'s form, and say that nothing went up', async function() {
        // Another code, from the form
        await saveWith('0'.repeat(32));
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
        expect(await screenError()).to.equal(`${NOT_UPLOADED}הטופס שממנו נשמר אינו של פתרון ההתנגשות שמתבצע עכשיו (למשל טופס ישן שנפתח שוב בכפתור "הקודם")`);
      });

      it('should take the code once only', async function() {
        const code = nonce();
        // The page after the first redirect has not loaded yet
        const load = contents.loadURL;
        contents.loadURL = url => {
          contents.loads.push({ url });
          return new Promise(() => {});
        };
        saved = true;
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`))).to.be.true;
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`))).to.be.true;
        await settle();
        contents.loadURL = load;
        // The second time it did not count, and the screen says so
        expect(await screenError()).to.match(/^נשמר בוויקי המקומי, לא הועלה: הטופס שממנו נשמר אינו/);
      });

      it('should leave a frame\'s redirect alone', async function() {
        const code = nonce();
        saved = true;
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`), false)).to.be.false;
        await settle();
        expect(uploads).to.deep.equal([]);
        // The code still counts for the page itself
        await saveWith(code);
        expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
      });

      it('should not take the code of an earlier resolution', async function() {
        const first = nonce();
        // Left without saving; resolved again
        contents.loadURL(pageUrl());
        await settle();
        await reopen();
        expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: true });
        expect(nonce()).to.not.equal(first);
        await saveWith(first);
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
      });

      it('should not take the code from a request other than the form, while the resolution goes on', async function() {
        const code = nonce();
        // A request of another page, redirected while the form is still
        // shown (and resolved)
        saved = true;
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`), true, `http://127.0.0.1:${port}/index.php?title=${encodeURIComponent('עמוד ראשי')}`)).to.be.true;
        await settle();
        expect(uploads).to.deep.equal([]);
        // Not from an edit page: nothing to say
        expect(await screenError()).to.equal(null);
      });

      it('should not take a code with no resolution in progress, nor from a link, nor from a page other than the form', async function() {
        const code = nonce();
        // From another page than the edit form
        contents.loadURL(`http://127.0.0.1:${port}/index.php?title=${encodeURIComponent('עמוד ראשי')}`);
        await settle();
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`))).to.be.true;
        await settle();
        expect(uploads).to.deep.equal([]);

        // A link to the page with the code (no redirect): ends the
        // resolution, as leaving does, and uploads nothing
        await reopen();
        expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: true });
        saved = true;
        contents.loadURL(pageUrl(`&hamichlolUploaded=${nonce()}.302`));
        await settle();
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;

        // No resolution in progress, a request that is not a form: stripped
        // all the same, and nothing to say
        if (view()) {
          await invoke('hide-outbox');
        }
        const loadsBefore = contents.loads.length;
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`), true, pageUrl())).to.be.true;
        await settle();
        expect(contents.loads.slice(loadsBefore).map(item => item.url)).to.deep.equal([pageUrl()]);
        expect(uploads).to.deep.equal([]);
        expect(view()).to.be.undefined;
        // From a form, with no resolution in progress: stripped, and nothing
        // to say either (a page's script could otherwise open the screen at
        // will: the review of 7e7bcb2)
        expect(redirect(pageUrl(`&hamichlolUploaded=${code}.302`))).to.be.true;
        await settle();
        expect(uploads).to.deep.equal([]);
        expect(view()).to.be.undefined;
      });

      it('should strip the parameter percent-encoded too, and say nothing with no resolution in progress', async function() {
        // Left: the resolution is over
        contents.loadURL(pageUrl());
        await settle();
        if (view()) {
          await invoke('hide-outbox');
        }
        const loadsBefore = contents.loads.length;
        // As MediaWiki appended it from a request (wpExtraQueryRedirect,
        // which the wiki's settings now drop from every save)
        expect(redirect(pageUrl(`&x=1&hamichlolUploade%64=${'0'.repeat(32)}.999`))).to.be.true;
        await settle();
        expect(contents.loads.slice(loadsBefore).map(item => item.url)).to.deep.equal([pageUrl('&x=1')]);
        expect(view()).to.be.undefined;
        expect(uploads).to.deep.equal([]);
        expect(fake.dialog.shown).to.deep.equal([]);
      });

      it('should say why nothing went up when the scan finds no edit after the save', async function() {
        const dataPath = serverManager.getPaths().dataPath;
        outbox.scan = async () => {
          const now = syncState().readOutbox(dataPath);
          delete now.entries[EXPERIMENTS];
          syncState().writeOutbox(dataPath, now);
        };
        const code = nonce();
        redirect(pageUrl(`&hamichlolUploaded=${code}.302`));
        await settle();
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
        expect(await screenError()).to.equal(`${NOT_UPLOADED}אין בדף הזה עריכה מקומית שממתינה להעלאה`);
      });

      it('should open the screen with the reason when the upload cannot start', async function() {
        const account = require('../src/sync/account');
        const status = account.getStatus;
        account.getStatus = () => ({ ...status(), loggedIn: false, username: null });
        await saveWith(nonce());
        expect(uploads).to.deep.equal([]);
        expect(view()).to.not.be.undefined;
        expect(await screenError()).to.equal(`${NOT_UPLOADED}יש להתחבר לאתר לפני העלאת עריכות`);
      });

      it('should go on with the resolution shown when another one\'s form does not open', async function() {
        const code = nonce();
        await reopen();
        // The page was not left (the user stayed on it)
        const load = contents.loadURL;
        contents.loadURL = () => Promise.reject(Object.assign(new Error('ERR_ABORTED (-3) loading'), { code: 'ERR_ABORTED', errno: -3 }));
        try {
          expect(await invoke('outbox-resolve', EXPERIMENTS)).to.deep.equal({ success: false, error: 'טופס העריכה לא נפתח: הדף שמוצג בוויקי נשאר פתוח' });
        } finally {
          contents.loadURL = load;
        }
        expect(await invoke('wiki-navigate', 'none')).to.include({ noticePage: EXPERIMENTS });
        // Its code still counts
        await saveWith(code);
        expect(uploads).to.deep.equal([[{ title: EXPERIMENTS, localRev: 302 }]]);
      });
    });

    it('should ask before leaving a page that asks so (an edit page with changes), but not for the page a submitted form leaves', async function() {
      const contents = wikiContents();
      const port = new URL(contents.url).port;
      const unload = () => {
        let prevented = false;
        contents.emit('will-prevent-unload', { preventDefault: () => { prevented = true; } });
        return prevented;
      };
      // Stay (the default)
      expect(unload()).to.be.false;
      expect(fake.dialog.syncShown.map(options => options.message)).to.deep.equal(['לצאת מהדף בלי לשמור?']);
      expect(fake.dialog.syncShown[0].buttons).to.deep.equal(['לצאת בלי לשמור', 'להישאר בדף']);
      // Leave
      fake.dialog.syncAnswers.push(0);
      expect(unload()).to.be.true;
      // Loaded by the app after a save (the code taken out): no question
      contents.loadURL = function(url) {
        this.loads = [...(this.loads || []), { url }];
        return new Promise(() => {});
      };
      contents.emit('will-redirect', { url: `http://127.0.0.1:${port}/index.php?title=x&hamichlolUploaded=${'1'.repeat(32)}.5`, isMainFrame: true, preventDefault: () => {} });
      expect(unload()).to.be.true;
      expect(fake.dialog.syncShown).to.have.lengthOf(2);
    });

    it('should open no form when the site\'s revision showed nothing to resolve, and say so on the screen', async function() {
      const outbox = require('../src/sync/outbox');
      const message = 'העריכה נעשתה על הטקסט של הגרסה הנוכחית שבאתר, ולכן אין התנגשות. היא ממתינה להעלאה';
      outbox.prepareResolution = async title => ({ title, settled: 'pending', message });
      outbox.scan = async () => {};
      const loadsBefore = wikiContents().loads.length;
      expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: true, settled: 'pending', message });
      // The screen stays, and the wiki shows no edit page
      expect(view()).to.not.be.undefined;
      expect((await invoke('outbox-state')).resolving).to.be.null;
      expect(wikiContents().loads.slice(loadsBefore).filter(load => load.options)).to.deep.equal([]);
      const window = fake.windows[0];
      expect(window.sent.filter(([channel, info]) => channel === 'wiki-changed' && info.notice)).to.satisfy(sent => sent.every(([, info]) => !info.notice.includes(message)));
    });

    it('should say why a conflict cannot be resolved now, and leave the screen open', async function() {
      const outbox = require('../src/sync/outbox');
      outbox.prepareResolution = async () => {
        throw new Error('לא הצלחתי לייבא את הדף מהאתר: אין חיבור');
      };
      expect(await invoke('outbox-resolve', 'בהתנגשות')).to.deep.equal({ success: false, error: 'לא הצלחתי לייבא את הדף מהאתר: אין חיבור' });
      expect(view()).to.not.be.undefined;
      expect((await invoke('outbox-state')).resolving).to.be.null;
      expect(wikiContents().loads.filter(load => load.options)).to.deep.equal([]);
    });

    it('should open the page on the site in the system browser', async function() {
      expect(await invoke('outbox-open-site', 'ירושלים')).to.deep.equal({ success: true });
      expect(fake.shell.opened).to.deep.equal([`https://www.hamichlol.org.il/w/index.php?title=${encodeURIComponent('ירושלים')}`]);
    });

    it('should give up on an edit only after asking', async function() {
      answerDialogs(1);
      expect(await invoke('outbox-discard', 'בהתנגשות')).to.include({ success: false, cancelled: true });
      expect((await invoke('outbox-state')).status.entries.map(item => item.title)).to.include('בהתנגשות');
      answerDialogs(0);
      expect(await invoke('outbox-discard', 'בהתנגשות')).to.deep.equal({ success: true });
      expect(fake.dialog.shown[1].message).to.include('בהתנגשות');
      expect(fake.dialog.shown[1].detail).to.include('לא תועלה לאתר');
      expect((await invoke('outbox-state')).status.entries.map(item => item.title)).to.not.include('בהתנגשות');
    });

    it('should say why the text cannot be copied when the local wiki cannot give it', async function() {
      const answer = await invoke('outbox-copy', 'בהתנגשות');
      expect(answer.success).to.be.false;
      expect(answer.error).to.be.a('string');
      expect(fake.clipboard.written).to.deep.equal([]);
    });

    it('should close before the wiki\'s commands, which never act on the wiki hidden under it', async function() {
      const wiki = wikiContents();
      const contents = view().webContents;
      // The view commands act on the screen while it is open
      findItem(fake.menu.current, 'zoomIn').click();
      expect(contents.zoomLevel).to.be.above(0);
      expect(wiki.zoomLevel).to.equal(0);
      findItem(fake.menu.current, 'devTools').click();
      expect(contents.devToolsToggled).to.equal(1);
      expect(wiki.devToolsToggled).to.equal(0);

      // The bar's buttons, and the wiki's menu items
      const focused = wiki.focused;
      await invoke('wiki-navigate', 'reload');
      expect(view()).to.be.undefined;
      expect(wiki.reloaded).to.equal(1);
      expect(wiki.focused).to.be.above(focused);
      for (const id of ['wikiHome', 'wikiBack', 'wikiForward', 'wikiReload']) {
        findItem(fake.menu.current, 'outbox').click();
        expect(view(), id).to.not.be.undefined;
        findItem(fake.menu.current, id).click();
        expect(view(), id).to.be.undefined;
      }
      // An unknown command leaves the screen, and the keyboard, where they are
      findItem(fake.menu.current, 'outbox').click();
      const before = wiki.focused;
      await invoke('wiki-navigate', 'nowhere');
      expect(view()).to.not.be.undefined;
      expect(wiki.focused).to.equal(before);
    });

    it('should close when the wiki stops, instead of covering the page that starts it again', async function() {
      expect(view()).to.not.be.undefined;
      await invoke('stop-servers');
      expect(view()).to.be.undefined;
      expect(fake.windows[0].contentView.children).to.deep.equal([]);
      // And does not open without it
      findItem(fake.menu.current, 'outbox').click();
      expect(view()).to.be.undefined;
    });
  });

  describe('Windows and quitting', function() {
    beforeEach(() => loadMain());

    it('should focus the existing window when the app is started again', function() {
      const [window] = fake.windows;
      window.minimized = true;

      fake.app.emit('second-instance');

      expect(window.minimized).to.be.false;
      expect(window.focused).to.equal(1);
      expect(fake.windows).to.have.lengthOf(1);
    });

    it('should open a new window when started again after its window was closed', function() {
      fake.windows[0].close();

      fake.app.emit('second-instance');

      expect(fake.windows).to.have.lengthOf(2);
      expect(fake.windows[1].loadedFile).to.include('index.html');
    });

    it('should open a window when activated with none open', function() {
      fake.app.emit('activate');
      expect(fake.windows).to.have.lengthOf(1);

      fake.windows[0].close();
      fake.app.emit('activate');
      expect(fake.windows).to.have.lengthOf(2);
    });

    it('should quit when the last window closes, except on macOS', function() {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      try {
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        fake.app.emit('window-all-closed');
        expect(fake.app.quitCalls).to.equal(0);

        Object.defineProperty(process, 'platform', { value: 'win32' });
        fake.app.emit('window-all-closed');
        expect(fake.app.quitCalls).to.equal(1);
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    });

    it('should stop the servers before it lets the app quit', async function() {
      await invoke('download-servers');
      await invoke('install-mediawiki', VALID_CONFIG);
      const { phpPort } = await invoke('start-servers');
      expect((await fetch(`http://127.0.0.1:${phpPort}/`)).status).to.equal(200);

      let prevented = 0;
      fake.app.emit('before-quit', { preventDefault: () => { prevented += 1; } });

      // The first attempt is held back while the servers are still running...
      expect(prevented).to.equal(1);
      expect(fake.app.quitCalls).to.equal(0);

      // ...and the app quits by itself once they have stopped
      for (let i = 0; i < 100 && fake.app.quitCalls === 0; i++) {
        await delay(20);
      }
      expect(fake.app.quitCalls).to.equal(1);
      expect(serverManager.getStatus().running).to.be.false;
      const stillServing = await fetch(`http://127.0.0.1:${phpPort}/`).then(() => true, () => false);
      expect(stillServing).to.be.false;
    });

    it('should let the second quit attempt through', async function() {
      fake.app.emit('before-quit', { preventDefault: () => {} });
      for (let i = 0; i < 100 && fake.app.quitCalls === 0; i++) {
        await delay(20);
      }

      let prevented = 0;
      fake.app.emit('before-quit', { preventDefault: () => { prevented += 1; } });

      expect(prevented).to.equal(0);
      expect(fake.app.quitCalls).to.equal(1);
    });
  });
});
