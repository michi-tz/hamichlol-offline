// End-to-end tests of the real application window, driven through Playwright.
//
// Not part of `npm test`: they need the Electron binary and a display.
//   npm run test:e2e                 (on Linux without a display: xvfb-run -a npm run test:e2e)
//
// Everything runs in DEV_MODE, where downloads and servers are simulated, so
// the tests are about the window: which step is shown, what the form accepts,
// how the wiki is shown, and that the state survives a restart of the app.
//
// The wiki is a WebContentsView of the main process, a child of the window's
// content view and not part of the app page, so it is inspected through the
// main process (wikiView() below).

const { describe, it, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const { _electron: electron } = require('playwright-core');

const { makeTempDir, removeDir, setEnv, installFakeProgram, FAKE_PHP, FAKE_DB_SERVER, CAN_RUN_FAKE_PROGRAMS, VALID_CONFIG } = require('../helpers');
const { startFakeSite } = require('../fixtures/fake-site');

const APP_DIR = path.join(__dirname, '..', '..');
// The main process's own copy, reached from app.evaluate()
const SERVER_MANAGER = path.join(APP_DIR, 'src', 'server-manager.js');

// Chromium's sandbox cannot start as root, nor on CI runners that restrict
// unprivileged user namespaces; HAMICHLOL_E2E_NO_SANDBOX=1 turns it off there.
const NO_SANDBOX = Boolean(process.env.HAMICHLOL_E2E_NO_SANDBOX) || (process.getuid ? process.getuid() === 0 : false);
const ADMIN_PASSWORD = 'admin-password-123';

describe('Application window (dev mode)', function() {
  this.timeout(60000);

  let dataDir;
  let profileDir;
  let app;
  let page;
  let pageErrors;

  async function launch(extraEnv = {}, extraArgs = []) {
    app = await electron.launch({
      executablePath: require('electron'),
      // Its own profile: nothing is written to the profile of a real
      // installation, and the single-instance lock cannot clash with an app
      // that is already open. Kept for the whole test, so restarts share it.
      args: [...(NO_SANDBOX ? ['--no-sandbox'] : []), `--user-data-dir=${profileDir}`, ...extraArgs, APP_DIR],
      // Never TwoColConflict from Gerrit: the fake wikis declare a real
      // MediaWiki release (HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS)
      env: { ...process.env, DEV_MODE: 'true', HAMICHLOL_DATA_DIR: dataDir, HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS: '1', ...extraEnv }
    });
    page = await app.firstWindow();
    pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => !document.getElementById('status').textContent.includes('ממתין להתקנה...') ||
      document.querySelectorAll('#toolsList li').length > 0);
  }

  async function close() {
    if (app) {
      await app.close();
      app = null;
    }
  }

  const visibleSteps = () => page.evaluate(() =>
    ['step1', 'step2', 'step3'].filter(id => document.getElementById(id).checkVisibility()));
  const status = () => page.textContent('#status');
  const waitForStep = id => page.waitForSelector(`#${id}`, { state: 'visible' });

  async function fillForm(values = {}) {
    const fields = { dbPassword: 'db-password', adminPassword: ADMIN_PASSWORD, ...values };
    for (const [id, value] of Object.entries(fields)) {
      await page.fill(`#${id}`, value);
    }
  }

  async function download() {
    await page.click('#downloadBtn');
    await waitForStep('step2');
  }

  async function install() {
    await fillForm();
    await page.click('#wikiSetupForm button[type=submit]');
    await waitForStep('step3');
  }

  const wikiMode = () => page.evaluate(() => document.body.classList.contains('wiki-mode'));

  // The wiki view as the main process sees it, or null when there is none
  const viewInfo = () => app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
    const window = BrowserWindow.getAllWindows()[0];
    // The window's own page is not among the children of its content view, and
    // the panel of alerts and messages (a page of the app) is not the wiki
    const views = window.contentView.children.filter(child => child instanceof WebContentsView &&
      !child.webContents.getURL().startsWith('file:'));
    if (views.length > 1) {
      throw new Error(`${views.length} wiki views in the window`);
    }
    const [view] = views;
    if (!view) {
      return null;
    }
    const contents = view.webContents;
    return {
      url: contents.getURL(),
      loading: contents.isLoading(),
      bounds: view.getBounds(),
      contentSize: window.getContentSize(),
      preferences: contents.getLastWebPreferences(),
      heading: contents.isLoading() ? null : await contents.executeJavaScript(
        "document.querySelector('h1') ? document.querySelector('h1').textContent : null"
      )
    };
  });

  // Run `code` in the wiki page, as if the user did it (clicks count as user
  // actions, so the history of the page behaves as it does for real clicks)
  const inWiki = code => app.evaluate(({ BrowserWindow, WebContentsView }, source) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
      !child.webContents.getURL().startsWith('file:'))
      .webContents.executeJavaScript(source, true), code);

  // The panel of alerts and messages: its view's bounds, and whether it is
  // the topmost view of the window; null while it is closed
  const panelInfo = () => app.evaluate(({ BrowserWindow, WebContentsView }) => {
    const children = BrowserWindow.getAllWindows()[0].contentView.children.filter(child => child instanceof WebContentsView);
    const index = children.findIndex(child => child.webContents.getURL().endsWith('/panel.html'));
    return index === -1 ? null : { bounds: children[index].getBounds(), topmost: index === children.length - 1 };
  });

  // Run `code` in the panel's page through the main process (Playwright does
  // not always attach to a view's page that was opened again)
  const inPanel = code => app.evaluate(({ BrowserWindow, WebContentsView }, source) =>
    BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
      child.webContents.getURL().endsWith('/panel.html')).webContents.executeJavaScript(source, true), code);

  // The panel's page (or another overlay's), to read and click in it
  async function panelPage(file = 'panel.html') {
    for (let i = 0; i < 100; i++) {
      // Among all the pages of the app: Playwright does not list a view's page
      // among its windows every time
      const found = app.context().pages().find(candidate => !candidate.isClosed() && candidate.url().endsWith(`/${file}`));
      if (found) {
        await found.waitForLoadState('domcontentloaded');
        return found;
      }
      await page.waitForTimeout(50);
    }
    throw new Error('The panel did not open');
  }

  // Wait until the wiki is shown and its page has loaded
  async function wikiView(predicate = info => info.url.startsWith('http://127.0.0.1:')) {
    await page.waitForFunction(() => document.body.classList.contains('wiki-mode'));
    for (let i = 0; i < 100; i++) {
      const info = await viewInfo();
      if (info && !info.loading && info.heading && predicate(info)) {
        return info;
      }
      await page.waitForTimeout(100);
    }
    throw new Error('The wiki did not load');
  }

  // Record links the app hands to the system browser instead of opening them
  const captureExternalLinks = () => app.evaluate(({ shell }) => {
    global.openedExternally = [];
    shell.openExternal = async url => {
      global.openedExternally.push(url);
    };
  });
  const openedExternally = () => app.evaluate(() => global.openedExternally);

  // The colours on the screen at points of the window's content area, given
  // as fractions of its width and height ([[0.5, 0.5], ...]), as '#RRGGBB'.
  // Read from the X display (ImageMagick's import), since a capture of the
  // page leaves out the wiki view; null where that is not available.
  // Where the screen cannot be read: a failure when the run requires it (CI),
  // else a note and no check
  function cannotReadScreen(reason) {
    if (/^(1|true|yes|on)$/i.test(process.env.HAMICHLOL_SYSTEM_TESTS_REQUIRED || '')) {
      throw new Error(`The screen must be checked (HAMICHLOL_SYSTEM_TESTS_REQUIRED), but ${reason}`);
    }
    console.log(`    (the screen is not checked: ${reason})`);
    return null;
  }

  async function screenColors(points) {
    const { execFileSync } = require('child_process');
    if (!process.env.DISPLAY) {
      return cannotReadScreen('there is no display');
    }
    try {
      execFileSync('import', ['-version'], { stdio: 'ignore' });
    } catch (error) {
      return cannotReadScreen('ImageMagick is not installed');
    }
    const area = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds());
    const file = path.join(dataDir, 'screen.png');
    execFileSync('import', ['-window', 'root', file]);
    const [screenWidth, screenHeight] = execFileSync('identify', ['-format', '%w %h', file], { encoding: 'utf8' }).trim().split(' ').map(Number);
    if (area.x < 0 || area.y < 0 || area.x + area.width > screenWidth || area.y + area.height > screenHeight) {
      return cannotReadScreen(`the window (${area.width}x${area.height}) does not fit the screen (${screenWidth}x${screenHeight}); run with xvfb-run -s "-screen 0 1600x1000x24"`);
    }
    return points.map(([fx, fy]) => {
      const x = Math.round(area.x + area.width * fx);
      const y = Math.round(area.y + area.height * fy);
      const text = execFileSync('convert', [file, '-crop', `1x1+${x}+${y}`, '+repage', '-depth', '8', 'txt:-'], { encoding: 'utf8' });
      return (/#([0-9A-F]{6})/i.exec(text) || [null, ''])[0].toUpperCase();
    });
  }

  // A small picture of each region of the window's content area, given as
  // fractions [left, top, width, height]: its pixels scaled down to 24 x 24,
  // as text, to tell whether the region changed; null where the screen cannot
  // be read (see screenColors)
  async function screenRegions(regions) {
    const { execFileSync } = require('child_process');
    if (!(await screenColors([[0.5, 0.5]]))) {
      return null;
    }
    const area = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds());
    const file = path.join(dataDir, 'screen.png');
    return regions.map(([fx, fy, fw, fh]) => {
      const geometry = `${Math.round(area.width * fw)}x${Math.round(area.height * fh)}+${Math.round(area.x + area.width * fx)}+${Math.round(area.y + area.height * fy)}`;
      const text = execFileSync('convert', [file, '-crop', geometry, '+repage', '-resize', '24x24!', '-depth', '8', 'txt:-'], { encoding: 'utf8' });
      return text.split('\n').slice(1).map(line => (/#[0-9A-F]{6}/i.exec(line) || [''])[0]);
    });
  }
  // The same, read again until `done(regions)` holds or `timeout` ms passed:
  // a view shows on the screen only once its page has painted, a little after
  // it is added. Resolves with the last reading (null where the screen cannot
  // be read), for the test to assert on.
  async function screenRegionsWhen(regions, done, timeout = 5000) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const read = await screenRegions(regions);
      if (!read || done(read) || Date.now() > deadline) {
        return read;
      }
    }
  }
  // The regions once the screen is settled (two readings in a row alike):
  // what was just shown may still be painting
  async function settledScreenRegions(regions, timeout = 5000) {
    let last = await screenRegions(regions);
    return last && screenRegionsWhen(regions, read => {
      const same = read.every((region, index) => changedPixels(last[index], region) === 0);
      last = read;
      return same;
    }, timeout);
  }
  // How many of the small picture's pixels differ by more than a little
  function changedPixels(before, after) {
    const value = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
    return before.filter((pixel, index) => {
      if (!pixel || !after[index]) {
        return false;
      }
      const [a, b] = [value(pixel), value(after[index])];
      return a.some((channel, at) => Math.abs(channel - b[at]) > 8);
    }).length;
  }

  const menuItem = id => app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu().getMenuItemById(itemId);
    return item ? { label: item.label, enabled: item.enabled } : null;
  }, id);
  const clickMenuItem = id => app.evaluate(({ Menu }, itemId) => {
    Menu.getApplicationMenu().getMenuItemById(itemId).click();
  }, id);

  beforeEach(async function() {
    dataDir = makeTempDir('e2e');
    profileDir = makeTempDir('e2e-profile');
    await launch();
  });

  afterEach(async function() {
    await close();
    removeDir(dataDir);
    removeDir(profileDir);
    expect(pageErrors, 'errors thrown in the page').to.deep.equal([]);
  });

  describe('The account on the site', function() {
    let site;

    beforeEach(async function() {
      site = await startFakeSite();
      // Pointed at the fake site, the app reaches it also in dev mode
      await close();
      await launch({ HAMICHLOL_SITE_URL: site.url, HAMICHLOL_OAUTH_CLIENT_ID: site.clientId });
    });

    afterEach(async function() {
      await site.close();
    });

    it('should log in through the browser, over the app\'s own network stack, and log out', async function() {
      expect(await menuItem('account')).to.include({ label: 'התחברות לאתר המכלול...', enabled: true });
      // The "browser" approves and comes back to the app; message boxes are recorded
      await app.evaluate(({ shell, dialog }) => {
        global.messages = [];
        dialog.showMessageBox = async (...args) => {
          global.messages.push(args[args.length - 1]);
          return { response: 0 };
        };
        shell.openExternal = async url => {
          await fetch(url, { redirect: 'follow' });
        };
      });

      await clickMenuItem('account');
      for (let i = 0; i < 100 && (await menuItem('account')).label !== 'התנתקות מהאתר (מוטי בוט)'; i++) {
        await page.waitForTimeout(100);
      }
      expect(await menuItem('account')).to.include({ label: 'התנתקות מהאתר (מוטי בוט)' });
      const messages = await app.evaluate(() => global.messages);
      expect(messages[0]).to.include({ title: 'מחובר לאתר' });

      // The token exchange and the profile went out through the app, with its own name
      const fromApp = site.requests.filter(request => !request.path.endsWith('/oauth2/authorize'));
      expect(fromApp.map(request => request.path)).to.include('/w/rest.php/oauth2/access_token').and.to.include('/w/rest.php/oauth2/resource/profile');
      for (const request of fromApp) {
        expect(request.userAgent).to.match(/^HamichlolOffline\/[\d.]+ \(desktop app\)$/);
      }

      await clickMenuItem('account');
      expect(await menuItem('account')).to.include({ label: 'התחברות לאתר המכלול...' });
    });

    it('should lay the panel over whatever is shown, without moving it, also when the servers start and stop', async function() {
      await download();
      await install();
      const setupBefore = await page.evaluate(() => document.querySelector('.setup').getBoundingClientRect().left);
      await page.evaluate(() => require('electron').ipcRenderer.invoke('show-notifications', 'alert'));
      await panelPage();
      // Over the setup screen, which stays where it was
      expect(await panelInfo()).to.include({ topmost: true });
      expect((await panelInfo()).bounds.y).to.equal(0);
      expect(await page.evaluate(() => document.querySelector('.setup').getBoundingClientRect().left)).to.equal(setupBefore);

      await page.evaluate(() => require('electron').ipcRenderer.invoke('hide-notifications'));
      await page.click('#startServersBtn');
      const shown = await wikiView();
      // The left and right strips of the window, before the panel opens over the wiki
      const strips = [[0.02, 0.2, 0.25, 0.6], [0.73, 0.2, 0.25, 0.6]];
      const before = await settledScreenRegions(strips);
      await page.evaluate(() => require('electron').ipcRenderer.invoke('show-notifications', 'alert'));
      await panelPage();
      // The wiki fills the window; the panel lies over it, below the bar
      expect(shown.bounds).to.deep.equal({ x: 0, y: 48, width: shown.contentSize[0], height: shown.contentSize[1] - 48 });
      for (let i = 0; i < 50 && !(await panelInfo()).topmost; i++) {
        await page.waitForTimeout(50);
      }
      const over = await panelInfo();
      expect(over).to.include({ topmost: true });
      expect(over.bounds.y).to.equal(48);
      expect(over.bounds.width).to.equal(380);
      // On the screen: the left of the window changed (the panel is there,
      // over the wiki), its right did not (the wiki, as it was)
      const after = before && await screenRegionsWhen(strips, read => changedPixels(before[0], read[0]) > 5);
      if (before && after) {
        expect(changedPixels(before[0], after[0]), 'pixels changed at the left').to.be.above(5);
        expect(changedPixels(before[1], after[1]), 'pixels changed at the right').to.equal(0);
      }
      // On opening, the keyboard is in the panel, but no tab is marked as focused
      expect(await inPanel("document.activeElement.id")).to.equal('notificationsPanel');
      // The keyboard stays in the panel when the state is updated
      await page.evaluate(() => require('electron').ipcRenderer.invoke('notifications-check'));
      await page.waitForTimeout(200);
      expect(await app.evaluate(({ BrowserWindow, WebContentsView }) =>
        BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
          child.webContents.getURL().endsWith('/panel.html')).webContents.isFocused())).to.be.true;

      await page.click('#stopServersBtn');
      await page.waitForFunction(() => !document.body.classList.contains('wiki-mode'));
      expect(await viewInfo()).to.be.null;
      expect((await panelInfo()).bounds.y).to.equal(0);
    });

    it('should show alerts and messages in the panel, and open them in the browser', async function() {
      const notice = (id, section, header) => ({
        id,
        section,
        timestamp: { utciso8601: '2026-12-01T10:00:00Z' },
        agent: { name: 'עורך' },
        '*': { header, body: 'פרטים', links: { primary: { url: `${site.url}/w/index.php?title=Talk:${id}` } } }
      });
      site.notifications = [
        notice(7, 'alert', '<img src=x onerror="window.injected=1"><strong>עורך</strong> הזכיר אותך'),
        notice(8, 'alert', 'תודה'),
        notice(9, 'message', 'הודעה בדף השיחה')
      ];
      await download();
      await install();
      await page.click('#startServersBtn');
      await wikiView();

      await app.evaluate(({ shell, dialog }) => {
        global.openedExternally = [];
        dialog.showMessageBox = async () => ({ response: 0 });
        shell.openExternal = async url => {
          if (url.includes('/oauth2/authorize')) {
            await fetch(url, { redirect: 'follow' });
          } else {
            global.openedExternally.push(url);
          }
        };
      });
      await clickMenuItem('account');
      await page.waitForFunction(() => document.querySelector('#alertsBtn .notifications-count').textContent === '2');
      expect(await page.textContent('#messagesBtn .notifications-count')).to.equal('1');
      expect((await menuItem('notifications')).label).to.equal('התראות והודעות מהאתר (3 שלא נקראו)');

      await page.click('#alertsBtn');
      const list = await panelPage();
      await list.waitForSelector('.panel-list button');
      expect(await list.textContent('#alertTab')).to.equal('התראות (2)');
      expect(await list.textContent('#messageTab')).to.equal('הודעות (1)');
      expect(await list.$$eval('.panel-list .item-header', lines => lines.map(line => line.textContent)))
        .to.deep.equal(['עורך הזכיר אותך', 'תודה']);
      expect(await list.evaluate(() => window.injected)).to.be.undefined;

      await list.click('#messageTab');
      await list.waitForFunction(() => document.querySelector('.panel-list .item-header').textContent === 'הודעה בדף השיחה');
      await list.click('.panel-list button');
      expect(await openedExternally()).to.deep.equal([`${site.url}/w/index.php?title=Talk:9`]);
      await list.waitForFunction(() => document.getElementById('messageTab').textContent === 'הודעות');
      await page.waitForFunction(() => document.querySelector('#messagesBtn .notifications-count').hidden);

      await list.click('#alertTab');
      await list.click('#panelMarkAllBtn');
      await page.waitForFunction(() => document.querySelector('#alertsBtn .notifications-count').hidden);

      // Escape closes it (and its page with it)
      await list.keyboard.press('Escape').catch(() => {});
      for (let i = 0; i < 50 && await panelInfo(); i++) {
        await page.waitForTimeout(50);
      }
      expect(await panelInfo()).to.be.null;

      // A long list stays where it was scrolled when the state changes
      site.notifications = Array.from({ length: 25 }, (unused, index) => notice(100 + index, 'alert', `התראה ${index}`));
      await page.click('#alertsBtn');
      const until = async condition => {
        for (let i = 0; i < 100; i++) {
          if (await inPanel(condition).catch(() => false)) {
            return true;
          }
          await page.waitForTimeout(50);
        }
        return false;
      };
      expect(await until("document.readyState === 'complete' && Boolean(document.getElementById('panelCheckBtn'))")).to.be.true;
      await inPanel("document.getElementById('panelCheckBtn').click()");
      expect(await until("document.querySelectorAll('.panel-list button').length === 25")).to.be.true;
      const scrolled = await inPanel("(() => { const list = document.getElementById('panelList'); list.scrollTop = list.scrollHeight; return list.scrollTop; })()");
      expect(scrolled).to.be.above(0);
      await inPanel("document.getElementById('panelCheckBtn').click()");
      expect(await until("!document.getElementById('panelCheckBtn').disabled")).to.be.true;
      expect(await inPanel("document.getElementById('panelList').scrollTop")).to.equal(scrolled);

      // Logging out closes it too
      expect(await panelInfo()).to.not.be.null;
      await clickMenuItem('account');
      for (let i = 0; i < 50 && await panelInfo(); i++) {
        await page.waitForTimeout(50);
      }
      expect(await panelInfo()).to.be.null;
    });
  });

  // The screen of the local edits waiting to be uploaded. Not in dev mode:
  // the app runs the fake PHP and database of the unit tests
  // (test/fixtures), whose wiki holds the edits, and uploads to the fake
  // site, reached under a name that is not this computer's (so the site is
  // taken for a real one: uploads only to the experiments page)
  describe('The local edits waiting to be uploaded', function() {
    this.timeout(120000);
    const EXPERIMENTS = 'משתמש:מוטי בוט/ניסויים';
    // Where the pictures of the screen go, for people to look at; none when unset
    const SCREENS = process.env.HAMICHLOL_E2E_SCREENSHOTS || null;
    let site;
    let wikiFile;

    const sampleWiki = () => ({
      pages: [
        { id: 1, ns: 0, title: 'ירושלים', latest: 101 },
        { id: 3, ns: 2, title: 'מוטי_בוט/ניסויים', latest: 301 },
        { id: 5, ns: 0, title: 'תל_אביב', latest: 501 }
      ],
      revisions: [
        { id: 100, page: 1, parent: 0, timestamp: '20261101100000', local: false, text: 'ירושלים היא בירת ישראל.\n\n== היסטוריה ==\nהעיר נוסדה לפני אלפי שנים.\n\n== גאוגרפיה ==\nהעיר שוכנת בהרי יהודה.' },
        { id: 101, page: 1, parent: 100, timestamp: '20261205100000', local: true, comment: 'הרחבת פרק ההיסטוריה', text: 'ירושלים היא בירת ישראל.\n\n== היסטוריה ==\nהעיר נוסדה לפני כחמשת אלפים שנה.\nבמהלך ההיסטוריה נכבשה פעמים רבות.\n\n== גאוגרפיה ==\nהעיר שוכנת בהרי יהודה.' },
        { id: 300, page: 3, parent: 0, timestamp: '20261102100000', local: false, text: 'ניסוי באתר' },
        { id: 301, page: 3, parent: 300, timestamp: '20261205120000', local: true, comment: 'ניסוי מהאפליקציה', text: 'ניסוי באתר\nשורה שנוספה בוויקי המקומי' },
        { id: 500, page: 5, parent: 0, timestamp: '20261104100000', local: false, text: 'תל אביב היא עיר.' },
        { id: 501, page: 5, parent: 500, timestamp: '20261205130000', local: true, comment: 'תיקון', text: 'תל אביב-יפו היא עיר בחוף הים.' }
      ],
      // What a diff must never bring into the screen
      compareExtra: '<tr><td colspan="4" class="diff-context" onclick="alert(1)" style="color:red" id="x"><img src="x" onerror="window.injected=1">' +
        '<script>window.injected=2</script><a href="https://evil.example/">קישור זר</a><style>body{display:none}</style></td></tr>'
    });

    // An installed wiki of the fake programs, in the data folder the app is
    // started on, set up here as outbox.test.js does
    async function installFakeWiki() {
      const restore = setEnv({ DEV_MODE: 'false', HAMICHLOL_USE_SYSTEM: 'false' });
      try {
        const serverManager = require(SERVER_MANAGER);
        serverManager.setDataPath(dataDir);
        const paths = serverManager.getPaths();
        installFakeProgram(paths.phpExe, FAKE_PHP);
        fs.writeFileSync(paths.phpIni, '');
        installFakeProgram(path.join(paths.mariadbDir, 'bin', 'mariadbd.exe'), FAKE_DB_SERVER);
        installFakeProgram(path.join(paths.mariadbDir, 'bin', 'mariadb-install-db.exe'), FAKE_DB_SERVER);
        fs.mkdirSync(path.join(paths.dbDataDir, 'mysql'), { recursive: true });
        const mw = paths.mediaWikiPath;
        for (const dir of ['maintenance', 'includes', 'cache']) {
          fs.mkdirSync(path.join(mw, dir), { recursive: true });
        }
        fs.writeFileSync(path.join(mw, 'index.php'), '<?php');
        fs.writeFileSync(path.join(mw, 'maintenance', 'install.php'), '');
        fs.writeFileSync(path.join(mw, 'maintenance', 'run.php'), '');
        const { DOWNLOADS } = require('../../src/versions');
        fs.writeFileSync(path.join(mw, 'includes', 'Defines.php'), `<?php\ndefine( 'MW_VERSION', '${DOWNLOADS.mediawiki.version}' );\n`);
        await serverManager.installMediaWiki(VALID_CONFIG);
        await serverManager.stopServers();
      } finally {
        restore();
      }
    }

    // Start the app on the wiki, with the edits found, and the browser's
    // part of a login and the message boxes answered (yes)
    async function startWithEdits(extraArgs = []) {
      await page.click('#startServersBtn');
      for (let i = 0; i < 200 && !/\(3, /.test(((await menuItem('outbox')) || {}).label || ''); i++) {
        await page.waitForTimeout(100);
      }
      expect(await menuItem('outbox')).to.include({ label: 'עריכות ממתינות להעלאה (3, אחת מהן בהתנגשות)', enabled: true });
      await stubDialogs();
    }

    // Message boxes answered and recorded; the "browser" approves a login
    async function stubDialogs() {
      await app.evaluate(({ shell, dialog }) => {
        global.messages = [];
        global.openedExternally = [];
        // What the next message boxes answer, in turn (the first button,
        // yes, when none is left)
        global.messageAnswers = [];
        dialog.showMessageBox = async (...args) => {
          global.messages.push(args[args.length - 1]);
          return { response: global.messageAnswers.length ? global.messageAnswers.shift() : 0 };
        };
        // The questions asked at once (leaving a page with changes), and
        // what they answer, in turn (the second button when none is left)
        global.syncMessages = [];
        global.syncAnswers = [];
        dialog.showMessageBoxSync = (...args) => {
          global.syncMessages.push(args[args.length - 1]);
          return global.syncAnswers.length ? global.syncAnswers.shift() : 1;
        };
        shell.openExternal = async url => {
          if (url.includes('/oauth2/authorize')) {
            const target = new URL(url);
            target.hostname = '127.0.0.1';
            await fetch(target.href, { redirect: 'follow' });
          } else {
            global.openedExternally.push(url);
          }
        };
      });
    }

    const screenInfo = () => app.evaluate(({ BrowserWindow, WebContentsView }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const children = window.contentView.children.filter(child => child instanceof WebContentsView);
      const index = children.findIndex(child => child.webContents.getURL().endsWith('/outbox.html'));
      return index === -1 ? null : { bounds: children[index].getBounds(), topmost: index === children.length - 1, contentSize: window.getContentSize() };
    });

    // Every element in `selector` of the screen, and its attributes, must be
    // what the screen's sanitizer allows (or the table it builds around them)
    const foreignMarkup = (screen, selector) => screen.evaluate(where => {
      const allowed = { TABLE: ['class'], COLGROUP: [], COL: ['class'], THEAD: [], TBODY: [], TR: [], TH: ['colspan'], TD: ['colspan', 'class'], DIV: ['class'], SPAN: ['class'], DEL: ['class'], INS: ['class'], BR: [] };
      const found = [];
      for (const node of document.querySelectorAll(`${where} *`)) {
        if (!Object.prototype.hasOwnProperty.call(allowed, node.tagName) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
          found.push(node.tagName);
          continue;
        }
        for (const attribute of node.attributes) {
          if (!allowed[node.tagName].includes(attribute.name)) {
            found.push(`${node.tagName}[${attribute.name}]`);
          }
        }
        for (const name of node.classList) {
          if (!/^(diff|diffchange)[a-z-]*$/.test(name)) {
            found.push(`${node.tagName}.${name}`);
          }
        }
        const span = node.getAttribute('colspan');
        if (span !== null && !/^[1-4]$/.test(span)) {
          found.push(`${node.tagName}[colspan=${span}]`);
        }
      }
      return found;
    }, selector);

    async function openScreen() {
      await clickMenuItem('outbox');
      const screen = await panelPage('outbox.html');
      await screen.waitForSelector('.entry');
      for (let i = 0; i < 50 && !(await screenInfo()).topmost; i++) {
        await page.waitForTimeout(50);
      }
      return screen;
    }

    async function saveScreenshot(name) {
      fs.mkdirSync(SCREENS, { recursive: true });
      // Drawn: the last state update reached the page
      await page.waitForTimeout(300);
      const png = await app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
          child.webContents.getURL().endsWith('/outbox.html'));
        return (await view.webContents.capturePage()).toPNG().toString('base64');
      });
      fs.writeFileSync(path.join(SCREENS, `${name}.png`), Buffer.from(png, 'base64'));
    }

    beforeEach(async function() {
      if (!CAN_RUN_FAKE_PROGRAMS) {
        this.skip();
      }
      site = await startFakeSite();
      site.pages = { [EXPERIMENTS]: { revid: 7000, timestamp: '2026-11-02T10:00:00Z', text: 'ניסוי באתר' } };
      await close();
      wikiFile = path.join(dataDir, 'fake-wiki.json');
      fs.writeFileSync(wikiFile, JSON.stringify(sampleWiki()));
      await installFakeWiki();
      fs.writeFileSync(path.join(dataDir, 'sync-pages.json'), JSON.stringify({
        'ירושלים': { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        [EXPERIMENTS]: { rev: 7000, timestamp: '2026-11-02T10:00:00Z' },
        'תל אביב': { rev: 9001, timestamp: '2026-11-04T12:00:00Z' }
      }));
    });

    afterEach(async function() {
      if (site) {
        await site.close();
      }
    });

    const env = () => ({
      DEV_MODE: 'false',
      HAMICHLOL_USE_SYSTEM: 'false',
      FAKE_PHP_WIKI: wikiFile,
      // Not this computer's name: the app takes it for a real site
      HAMICHLOL_SITE_URL: `http://fake-site.test:${new URL(site.url).port}`,
      HAMICHLOL_OAUTH_CLIENT_ID: site.clientId
    });
    const RESOLVE = '--host-resolver-rules=MAP fake-site.test 127.0.0.1';

    it('should list the edits over the whole window below the bar, show their diffs, and upload the chosen ones', async function() {
      await launch(env(), [RESOLVE]);
      await startWithEdits();
      await page.waitForFunction(() => document.body.classList.contains('wiki-mode'));
      // The bar, and the two sides of the wiki, before the screen opens
      const regions = [[0.3, 0.01, 0.4, 0.04], [0.02, 0.2, 0.25, 0.6], [0.73, 0.2, 0.25, 0.6]];
      const before = await settledScreenRegions(regions);
      const screen = await openScreen();

      // Over the whole window below the bar, at the top of the views
      const info = await screenInfo();
      expect(info.topmost).to.be.true;
      expect(info.bounds).to.deep.equal({ x: 0, y: 48, width: info.contentSize[0], height: info.contentSize[1] - 48 });
      // On the screen: both sides covered, the bar as it was; the list at the
      // right (the page is right to left), the diff at the left
      const after = before && await screenRegionsWhen(regions, read => changedPixels(before[1], read[1]) > 5 && changedPixels(before[2], read[2]) > 5);
      if (before && after) {
        expect(changedPixels(before[0], after[0]), 'pixels changed in the bar').to.equal(0);
        expect(changedPixels(before[1], after[1]), 'pixels changed at the left').to.be.above(5);
        expect(changedPixels(before[2], after[2]), 'pixels changed at the right').to.be.above(5);
      }
      const panes = await screen.evaluate(() => ['.list-pane', '.detail-pane'].map(selector => document.querySelector(selector).getBoundingClientRect().left));
      expect(panes[0]).to.be.above(panes[1]);

      // The three edits: one allowed, one not (the real site, for now), one in conflict
      expect(await screen.$$eval('.entry .title', titles => titles.map(title => title.textContent))).to.have.members(['ירושלים', EXPERIMENTS, 'תל אביב']);
      const entry = title => `.entry[data-title="${title}"]`;
      expect(await screen.$(`${entry('ירושלים')} input`)).to.be.null;
      expect(await screen.textContent(entry('ירושלים'))).to.include('העלאה מוגבלת כרגע לדף הניסויים');
      expect(await screen.$(`${entry('תל אביב')} input`)).to.be.null;
      expect(await screen.textContent(entry('תל אביב'))).to.include('לא ידוע על איזו גרסה');
      // Every edit that can be uploaded is chosen beforehand (the owner's
      // decision, 9 December 2026), and "select all" and the count say so;
      // nothing can be uploaded before logging in
      expect(await screen.$eval(`${entry(EXPERIMENTS)} input`, box => [box.checked, box.disabled])).to.deep.equal([true, true]);
      expect(await screen.$eval('#selectAll', box => [box.checked, box.indeterminate, box.disabled])).to.deep.equal([true, false, true]);
      expect(await screen.textContent('#selectionCount')).to.equal('נבחרו 1');
      expect(await screen.isDisabled('#uploadBtn')).to.be.true;
      expect(await screen.textContent('#blockedText')).to.include('יש להתחבר');

      // No Node.js in it: only the calls of its preload
      expect(await screen.evaluate(() => [typeof require, typeof process, typeof window.outboxApi.upload, typeof window.outboxApi.send])).to.deep.equal(['undefined', 'undefined', 'function', 'undefined']);

      // The diff, from the local wiki, without anything else it held
      await screen.click(entry('ירושלים'));
      await screen.waitForSelector('table.diff td.diff-addedline');
      expect(await screen.textContent('table.diff')).to.include('במהלך ההיסטוריה נכבשה פעמים רבות').and.to.include('קישור זר');
      expect(await foreignMarkup(screen, '#detailBody')).to.deep.equal([]);
      expect(await screen.$$('script:not([src]), img, a, body style')).to.have.lengthOf(0);

      // Logged in from the screen
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.check(`${entry(EXPERIMENTS)} input`);
      // Logged out and in again meanwhile: the choice stays, only the box is off
      await clickMenuItem('account');
      await screen.waitForSelector('#blockedNotice', { state: 'visible' });
      expect(await screen.$eval(`${entry(EXPERIMENTS)} input`, box => [box.checked, box.disabled])).to.deep.equal([true, true]);
      expect(await screen.isDisabled('#uploadBtn')).to.be.true;
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      expect(await screen.$eval(`${entry(EXPERIMENTS)} input`, box => [box.checked, box.disabled])).to.deep.equal([true, false]);
      await screen.click('#uploadBtn');
      await screen.waitForFunction(() => /הועלתה/.test(document.getElementById('resultList').textContent));
      const asked = (await app.evaluate(() => global.messages)).find(message => message.title === 'העלאה לאתר המכלול');
      expect(asked.message).to.equal('להעלות עריכה אחת לאתר המכלול?');
      expect(asked.detail).to.include('מוטי בוט').and.to.include(EXPERIMENTS);
      expect(site.edits.map(edit => [edit.title, edit.text, edit.baserevid])).to.deep.equal([[EXPERIMENTS, 'ניסוי באתר\nשורה שנוספה בוויקי המקומי', '7000']]);
      await screen.waitForFunction(title => !document.querySelector(`.entry[data-title="${title}"]`), EXPERIMENTS);

      // An edit made while the screen is open arrives chosen; one the user
      // left out stays out when the list is looked at again
      const later = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      const experiments = later.pages.find(item => item.id === 3);
      later.revisions.push({ id: 302, page: 3, parent: experiments.latest, timestamp: '20261209100000', local: true, comment: 'עוד ניסוי', text: 'ניסוי באתר\nשורה שנוספה בוויקי המקומי\nועוד שורה' });
      experiments.latest = 302;
      fs.writeFileSync(wikiFile, JSON.stringify(later));
      await screen.click('#refreshBtn');
      await screen.waitForSelector(`${entry(EXPERIMENTS)} input`);
      expect(await screen.$eval(`${entry(EXPERIMENTS)} input`, box => box.checked)).to.be.true;
      expect(await screen.textContent('#selectionCount')).to.equal('נבחרו 1');
      await screen.uncheck(`${entry(EXPERIMENTS)} input`);
      expect(await screen.$eval('#selectAll', box => [box.checked, box.indeterminate])).to.deep.equal([false, false]);
      expect(await screen.isDisabled('#uploadBtn')).to.be.true;
      await screen.click('#refreshBtn');
      await screen.waitForFunction(() => !/מחפש/.test(document.getElementById('listStatus').textContent));
      await page.waitForTimeout(300);
      expect(await screen.$eval(`${entry(EXPERIMENTS)} input`, box => box.checked)).to.be.false;

      // A conflict: the reason, the diff, the page on the site, the text, giving up
      await screen.click(entry('תל אביב'));
      await screen.waitForSelector('table.diff td.diff-addedline');
      expect(await screen.isVisible('#copyBtn')).to.be.true;
      expect(await screen.isVisible('#discardBtn')).to.be.true;
      expect(await screen.textContent('#detailLines')).to.include('התנגשות');
      await screen.click('#copyBtn');
      await screen.waitForFunction(() => document.getElementById('actionStatus').textContent.includes('הועתק'));
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).to.equal('תל אביב-יפו היא עיר בחוף הים.');
      await screen.click('#openSiteBtn');
      await page.waitForTimeout(200);
      expect(await app.evaluate(() => global.openedExternally)).to.deep.equal([`${env().HAMICHLOL_SITE_URL}/w/index.php?title=${encodeURIComponent('תל אביב').replace(/%20/g, '+')}`]);
      await screen.click('#discardBtn');
      await screen.waitForFunction(() => !document.querySelector('.entry[data-title="תל אביב"]'));
      expect((await app.evaluate(() => global.messages)).find(message => message.title === 'ויתור על עריכה').detail).to.include('לא תועלה לאתר');
      expect(site.edits).to.have.lengthOf(1);
      expect(await menuItem('outbox')).to.include({ label: 'עריכות ממתינות להעלאה (2)' });

      // Closing it leaves the wiki as it was
      await screen.keyboard.press('Escape').catch(() => {});
      for (let i = 0; i < 50 && await screenInfo(); i++) {
        await page.waitForTimeout(50);
      }
      expect(await screenInfo()).to.be.null;
      const closed = before && await screenRegionsWhen(regions, read => changedPixels(before[1], read[1]) === 0);
      if (before && closed) {
        expect(changedPixels(before[1], closed[1]), 'the wiki at the left, after closing').to.equal(0);
      }

      // Opened again, after the page was edited once more (the list saved
      // has the edit before it) and with a slow scan: until the scan ends the
      // edit is drawn chosen and nothing can be chosen or uploaded; then it
      // is chosen at its new revision, also the one left out before
      const reopened = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      const page3 = reopened.pages.find(item => item.id === 3);
      reopened.revisions.push({ id: 303, page: 3, parent: page3.latest, timestamp: '20261209110000', local: true, comment: 'עוד אחד', text: 'ניסוי באתר\nשורה שנוספה בוויקי המקומי\nועוד שורה\nושורה שלישית' });
      page3.latest = 303;
      reopened.scanDelayMs = 3000;
      fs.writeFileSync(wikiFile, JSON.stringify(reopened));
      const again = await openScreen();
      expect(await again.$eval(`${entry(EXPERIMENTS)} input`, box => [box.checked, box.disabled])).to.deep.equal([true, true]);
      expect(await again.isDisabled('#uploadBtn')).to.be.true;
      expect(await again.isDisabled('#selectAll')).to.be.true;
      await again.waitForSelector(`${entry(EXPERIMENTS)} input:not(:disabled)`);
      expect(await again.$eval(`${entry(EXPERIMENTS)} input`, box => box.checked)).to.be.true;
      expect(await again.textContent('#selectionCount')).to.equal('נבחרו 1');
      expect(await again.isDisabled('#uploadBtn')).to.be.false;
      expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-outbox.json'), 'utf8')).entries[EXPERIMENTS]).to.include({ localRev: 303 });

      // Edited again while the screen is open, after that scan: no longer
      // chosen (its new text was not looked at), not chosen again, and the
      // upload sends nothing for it
      const edited = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      edited.revisions.push({ id: 304, page: 3, parent: 303, timestamp: '20261209120000', local: true, comment: 'ועוד', text: 'ניסוי באתר\nשורה חדשה לגמרי' });
      edited.pages.find(item => item.id === 3).latest = 304;
      delete edited.scanDelayMs;
      fs.writeFileSync(wikiFile, JSON.stringify(edited));
      await again.click('#refreshBtn');
      await again.waitForFunction(() => !/מחפש/.test(document.getElementById('listStatus').textContent));
      await again.waitForSelector(`${entry(EXPERIMENTS)} input:not(:checked)`);
      await page.waitForTimeout(300);
      expect(await again.$eval(`${entry(EXPERIMENTS)} input`, box => [box.checked, box.disabled])).to.deep.equal([false, false]);
      expect(await again.textContent('#selectionCount')).to.equal('');
      expect(await again.isDisabled('#uploadBtn')).to.be.true;
      const sentBefore = site.edits.length;
      await again.$eval('#uploadBtn', button => button.click());
      await page.waitForTimeout(300);
      expect(site.edits).to.have.lengthOf(sentBefore);
    });

    it('should say when the site merged an upload, keep the page to import again across a restart, and show what the site has', async function() {
      // Three lines: the local edit changes the first, someone on the site the
      // last; a line between them, so diff3 merges the two
      const wiki = sampleWiki();
      wiki.revisions.find(item => item.id === 300).text = 'ניסוי באתר\nשורה שנייה\nשורה שלישית';
      wiki.revisions.find(item => item.id === 301).text = 'ניסוי מקומי\nשורה שנייה\nשורה שלישית';
      fs.writeFileSync(wikiFile, JSON.stringify(wiki));
      site.pages[EXPERIMENTS].text = 'ניסוי באתר\nשורה שנייה\nשורה שלישית';
      site.changeBeforeEdit = EXPERIMENTS;
      const merged = 'ניסוי מקומי\nשורה שנייה\nשורה שלישית (someone else)';
      // The import of the page from the site fails, at once and when asked
      site.exportFails = 2;
      await launch(env(), [RESOLVE]);
      await startWithEdits();
      let screen = await openScreen();
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.check(`.entry[data-title="${EXPERIMENTS}"] input`);
      await screen.click('#uploadBtn');
      await screen.waitForSelector('#mergedList button.refresh-page');
      await screen.waitForFunction(() => /לא הצלחתי לעדכן את הדף המקומי/.test(document.getElementById('resultList').textContent));
      const said = await screen.textContent('#resultList');
      expect(said).to.include('העריכה עלתה ומוזגה באתר. לא הצלחתי לעדכן את הדף המקומי:');
      expect(said).to.include('אפשר לייבא אותו מחדש');
      expect(await screen.textContent('#mergedList')).to.include(EXPERIMENTS).and.to.include('עדיין לא יובא מהאתר');
      expect(site.pages[EXPERIMENTS].text).to.equal(merged);
      // Not in the list any more: uploaded
      await screen.waitForFunction(title => !document.querySelector(`.entry[data-title="${title}"]`), EXPERIMENTS);
      if (SCREENS) {
        await saveScreenshot('5-merged-not-refreshed');
      }
      // Asked again: fails again, and says so
      await screen.click('#mergedList button.refresh-page');
      for (let i = 0; i < 100 && site.exportFails > 0; i++) {
        await page.waitForTimeout(50);
      }
      await screen.waitForFunction(() => !/מייבא מהאתר/.test(document.getElementById('mergedList').textContent) && document.querySelector('#mergedList button.refresh-page'));
      expect(await screen.textContent('#mergedList')).to.include('עדיין לא יובא מהאתר');

      // After a restart: still listed (the login is not kept here, so it is
      // not tried by itself; the main process's tests cover that)
      await close();
      await launch(env(), [RESOLVE]);
      await page.click('#startServersBtn');
      for (let i = 0; i < 200 && !((await menuItem('outbox')) || {}).enabled; i++) {
        await page.waitForTimeout(100);
      }
      await stubDialogs();
      screen = await openScreen();
      await screen.waitForSelector(`#mergedList li[data-title="${EXPERIMENTS}"]`);
      expect(await screen.textContent('#mergedList')).to.include('עדיין לא יובא מהאתר');
      expect(await screen.isDisabled('#mergedList button.refresh-page')).to.be.true;
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.click('#mergedList button.refresh-page');
      await screen.waitForSelector('#mergedList button.refresh-diff');
      expect(await screen.textContent('#mergedList')).to.include('הדף המקומי עודכן לגרסה שבאתר');
      // The site's revision is the page's in the local wiki now
      const local = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      const top = local.revisions.find(item => item.id === local.pages.find(item => item.id === 3).latest);
      expect(top).to.include({ local: false, text: merged });
      expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-pages.json'), 'utf8'))[EXPERIMENTS].rev).to.equal(site.pages[EXPERIMENTS].revid);
      expect(await screen.$(`.entry[data-title="${EXPERIMENTS}"]`)).to.be.null;
      // What the site has, against what was sent
      await screen.click('#mergedList button.refresh-diff');
      await screen.waitForSelector('table.diff');
      expect(await screen.textContent('#detailBody')).to.include('כך נראה הדף באתר לעומת מה ששלחת');
      expect(await screen.$$eval('table.diff th', cells => cells.map(cell => cell.textContent))).to.deep.equal(['מה ששלחת', 'מה שנשמר באתר']);
      if (SCREENS) {
        await saveScreenshot('6-merged-what-the-site-has');
      }
      await screen.click('#mergedList button.refresh-dismiss');
      await screen.waitForSelector('#mergedBox', { state: 'hidden' });
    });

    it('should resolve a conflict in the wiki\'s own edit page: the screen closes, the form has the text, the bar says what to do', async function() {
      // The page changed on the site since: its current revision is newer
      // than the local edit, so it can be the current one here
      site.pages['תל אביב'] = { revid: 9005, timestamp: '2026-12-06T09:00:00Z', text: 'תל אביב היא עיר גדולה.' };
      await launch(env(), [RESOLVE]);
      await startWithEdits();
      const screen = await openScreen();
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.click('.entry[data-title="תל אביב"]');
      await screen.waitForSelector('#resolveBtn', { state: 'visible' });
      expect(await screen.textContent('#detailLines')).to.include('טופס העריכה של הוויקי המקומי');
      if (SCREENS) {
        await saveScreenshot('7-conflict-resolve-button');
      }
      // Ones that cannot be resolved so have no button (none here): the
      // resolvable one has it
      await screen.click('#resolveBtn');
      for (let i = 0; i < 100 && await screenInfo(); i++) {
        await page.waitForTimeout(100);
      }
      expect(await screenInfo()).to.be.null;
      // The site's revision was asked for and imported
      expect(site.requests.filter(request => request.params.export === '1').map(request => request.params.titles)).to.deep.equal(['תל אביב']);

      // The wiki shows the edit page, sent by POST, with the edit's text
      const wikiPage = async () => app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
          child.webContents.getURL().startsWith('http://127.0.0.1:'));
        return view ? {
          url: view.webContents.getURL(),
          text: await view.webContents.executeJavaScript("document.getElementById('wpTextbox1') ? document.getElementById('wpTextbox1').value : null"),
          editRevId: await view.webContents.executeJavaScript("document.querySelector('input[name=editRevId]') ? document.querySelector('input[name=editRevId]').value : null"),
          posted: await view.webContents.executeJavaScript("document.getElementById('editform') ? document.getElementById('editform').dataset.postedEditRevId : null")
        } : null;
      });
      let shown = null;
      for (let i = 0; i < 100 && !(shown && shown.text); i++) {
        await page.waitForTimeout(100);
        shown = await wikiPage();
      }
      expect(shown.text).to.equal('תל אביב-יפו היא עיר בחוף הים.');
      expect(shown.url).to.match(/action=submit$/);
      expect(shown.url).to.not.include(encodeURIComponent('תל אביב-יפו'));
      // Which revision of the site its base is was not known, but the local
      // revision it was made on is (500): MediaWiki merges from that one
      // (the owner's decision, 8 December 2026). The fake never merges: the
      // answer is the form in place of MediaWiki's conflict screen, on the
      // page's current revision
      expect(shown.posted).to.equal('500');
      expect(shown.editRevId).to.not.equal('500');
      // The guidance, in the bar, in place of the title
      await page.waitForSelector('#wikiNotice', { state: 'visible' });
      expect(await page.textContent('#wikiNoticeText')).to.equal('פתרון התנגשות בוויקי המקומי. מה לעשות, ומה עושה כל אחד משני כפתורי השמירה, כתוב בראש הדף');
      expect(await page.textContent('#wikiNoticePage')).to.equal('תל אביב');
      expect(await page.isVisible('#wikiTitle')).to.be.false;
      if (SCREENS) {
        fs.mkdirSync(SCREENS, { recursive: true });
        await page.waitForTimeout(300);
        // The bar (the app's page), and the wiki's view below it
        const [bar, wiki] = await app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
          const window = BrowserWindow.getAllWindows()[0];
          const view = window.contentView.children.find(child => child instanceof WebContentsView && child.webContents.getURL().startsWith('http://127.0.0.1:'));
          return [(await window.capturePage({ x: 0, y: 0, width: window.getContentSize()[0], height: 48 })).toPNG().toString('base64'),
            (await view.webContents.capturePage()).toPNG().toString('base64')];
        });
        fs.writeFileSync(path.join(SCREENS, '8-resolve-bar.png'), Buffer.from(bar, 'base64'));
        fs.writeFileSync(path.join(SCREENS, '9-resolve-edit-page.png'), Buffer.from(wiki, 'base64'));
      }

      // Left without saving: the guidance goes, the edit stays a conflict
      await page.click('#wikiHomeBtn');
      await page.waitForSelector('#wikiNotice', { state: 'hidden' });
      const kept = JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-outbox.json'), 'utf8')).entries['תל אביב'];
      expect(kept).to.include({ status: 'conflict', localRev: 501 });
    });

    it('should put the site\'s text on top when its revision is older than the local edit, and say so in the bar and the list', async function() {
      // Older by the clock than the local edit (5 December): imported under it
      site.pages['תל אביב'] = { revid: 9004, timestamp: '2026-12-04T09:00:00Z', text: 'תל אביב היא עיר ישנה.' };
      await launch(env(), [RESOLVE]);
      await startWithEdits();
      let screen = await openScreen();
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.click('.entry[data-title="תל אביב"]');
      await screen.click('#resolveBtn');
      for (let i = 0; i < 100 && await screenInfo(); i++) {
        await page.waitForTimeout(100);
      }
      expect(await screenInfo()).to.be.null;
      // The site's text, on top of the local edit, by the system user
      const local = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      const top = local.revisions.find(item => item.id === local.pages.find(entry => entry.id === 5).latest);
      expect(top).to.include({ user: 'Maintenance script', text: 'תל אביב היא עיר ישנה.', comment: 'הגרסה שבאתר (לפתרון התנגשות)' });
      await page.waitForSelector('#wikiNotice', { state: 'visible' });
      expect(await page.textContent('#wikiNotice')).to.include('הדף מציג כרגע את הגרסה שבאתר; העריכה שלך שמורה');
      if (SCREENS) {
        fs.mkdirSync(SCREENS, { recursive: true });
        await page.waitForTimeout(300);
        const bar = await app.evaluate(async ({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows()[0];
          return (await window.capturePage({ x: 0, y: 0, width: window.getContentSize()[0], height: 48 })).toPNG().toString('base64');
        });
        fs.writeFileSync(path.join(SCREENS, '10-site-copy-bar.png'), Buffer.from(bar, 'base64'));
      }
      // The guidance comes first and the title after it, apart
      expect(await page.textContent('#wikiNoticeText')).to.match(/^פתרון התנגשות/);
      expect(await page.textContent('#wikiNoticePage')).to.equal('תל אביב');
      expect(await page.getAttribute('#wikiNotice', 'title')).to.match(/העריכה שלך שמורה\nדף: תל אביב$/);

      // At the smallest window size, logged in (the notification buttons
      // show), with an error in the status pill and a title of 60
      // characters, every guidance is whole inside the notice box: this one
      // (with the site's copy on top) as it came, and the others as main.js
      // has them (main-process.test.js holds their exact text). The error and
      // the title are put in the page as refreshView and showWikiPage would.
      const size = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize());
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560));
      await page.waitForFunction(() => window.innerWidth <= 760);
      expect(await page.isVisible('#alertsBtn')).to.be.true;
      const copy = 'הדף מציג כרגע את הגרסה שבאתר; העריכה שלך שמורה';
      const guidance = {
        mergeWithCopy: await page.textContent('#wikiNoticeText'),
        overwrite: 'לא ידוע על איזו גרסה נעשתה העריכה, ולכן שמירה תחליף את הטקסט שבאתר בטקסט שבטופס. פרטים בראש הדף'
      };
      guidance.overwriteWithCopy = `${guidance.overwrite}. ${copy}`;
      const fits = await page.evaluate(texts => {
        const indicator = document.getElementById('serversIndicator');
        indicator.className = 'bar-status error';
        indicator.querySelector('.bar-status-label').textContent = 'עצירת השרתים נכשלה';
        indicator.querySelector('.bar-status-detail').textContent = 'Error: the database server did not stop in time (code 1)';
        document.getElementById('wikiNoticePage').textContent = 'משתמש:מוטי בוט/ניסויים/רשימת ראשי הממשלה של מדינת ישראל לפי שנים'.slice(0, 60);
        const notice = document.getElementById('wikiNotice');
        const text = document.getElementById('wikiNoticeText');
        const result = {};
        for (const [name, value] of Object.entries(texts)) {
          text.textContent = value;
          const box = notice.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(text);
          const rects = [...range.getClientRects()];
          result[name] = rects.length > 0 && rects.every(rect => rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5 &&
            rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
        }
        return result;
      }, guidance);
      expect(fits).to.deep.equal(Object.fromEntries(Object.keys(guidance).map(name => [name, true])));
      expect(await page.$eval('#wikiBar', bar => [bar.getBoundingClientRect().height, bar.scrollWidth <= bar.clientWidth])).to.deep.equal([48, true]);
      await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setSize(width, height), size);

      // Left without saving: the edit stays a conflict, and the list says
      // what the page shows
      await page.click('#wikiHomeBtn');
      await page.waitForSelector('#wikiNotice', { state: 'hidden' });
      screen = await openScreen();
      await screen.click('.entry[data-title="תל אביב"]');
      // In the very words of the bar
      await screen.waitForFunction(text => document.getElementById('detailLines').textContent.includes(text), copy);
      if (SCREENS) {
        await saveScreenshot('11-site-copy-in-the-list');
      }
      const kept = JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-outbox.json'), 'utf8')).entries['תל אביב'];
      expect(kept).to.include({ status: 'conflict', localRev: 501, showsSiteCopy: true });
    });

    // The edit in the experiments page in conflict (which revision of the
    // site it was made on is not known: its record names another time), and
    // a newer revision on the site; resolved in the edit page, saved there
    // with one of its two buttons
    // The experiments page resolved in the edit page, up to its form:
    // { code (the form's one-time code), wiki(script) (the view's address,
    // history and the script's result) }. The first post is a conflict (on a
    // revision older than the page's current one), which the fake wiki
    // answers as the hooks do in place of MediaWiki's conflict screen (the
    // kind "replace"), or, with FAKE_PHP_CONFLICT_SCREEN=columns in
    // `extraEnv`, as TwoColConflict's screen
    async function openResolveForm(extraEnv = {}) {
      fs.writeFileSync(path.join(dataDir, 'sync-pages.json'), JSON.stringify({
        'ירושלים': { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        [EXPERIMENTS]: { rev: 7000, timestamp: '2026-11-02T11:00:00Z' },
        'תל אביב': { rev: 9001, timestamp: '2026-11-04T12:00:00Z' }
      }));
      site.pages[EXPERIMENTS] = { revid: 7005, timestamp: '2026-12-06T09:00:00Z', text: 'ניסוי באתר, אחרי שינוי באתר' };
      await launch({ ...env(), ...extraEnv }, [RESOLVE]);
      await page.click('#startServersBtn');
      for (let i = 0; i < 200 && !/בהתנגשות/.test(((await menuItem('outbox')) || {}).label || ''); i++) {
        await page.waitForTimeout(100);
      }
      await stubDialogs();
      const screen = await openScreen();
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.click(`.entry[data-title="${EXPERIMENTS}"]`);
      await screen.click('#resolveBtn');
      for (let i = 0; i < 100 && await screenInfo(); i++) {
        await page.waitForTimeout(100);
      }
      expect(await screenInfo()).to.be.null;
      const wiki = async (code = 'null') => app.evaluate(async ({ BrowserWindow, WebContentsView }, script) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
          child.webContents.getURL().startsWith('http://127.0.0.1:'));
        return view ? { url: view.webContents.getURL(), history: view.webContents.navigationHistory.getAllEntries().map(entry => entry.url), result: await view.webContents.executeJavaScript(script) } : null;
      }, code);
      // The first answer: the form of the resolution, with both buttons (the
      // fake shows it as MediaWiki shows its conflict screen)
      let shown = null;
      for (let i = 0; i < 100 && !(shown && shown.result); i++) {
        await page.waitForTimeout(100);
        shown = await wiki("document.getElementById('hamichlolUpload') && document.getElementById('wpSave') ? document.querySelector('input[name=hamichlolNonce]').value : null");
      }
      expect(shown.result).to.match(/^[0-9a-f]{32}$/);
      expect(shown.url).to.match(/action=submit$/);
      expect((await wiki("document.querySelector('input[name=hamichlolResolve]').value")).result).to.equal(extraEnv.FAKE_PHP_CONFLICT_SCREEN || 'replace');
      await page.waitForSelector('#wikiNotice', { state: 'visible' });
      // The same whatever the screen: what to do is at the top of the page
      expect(await page.textContent('#wikiNoticeText')).to.equal('פתרון התנגשות בוויקי המקומי. מה לעשות, ומה עושה כל אחד משני כפתורי השמירה, כתוב בראש הדף');
      expect(site.edits).to.deep.equal([]);
      return { code: shown.result, wiki };
    }

    // The same, then saved with `button`: the screen of the edits waiting
    // to be uploaded opens again
    async function resolveExperiments(button, extraEnv = {}) {
      const { code, wiki } = await openResolveForm(extraEnv);
      await wiki(`document.getElementById('${button}').click()`);
      // The screen of the edits waiting to be uploaded, again
      for (let i = 0; i < 150 && !(await screenInfo()); i++) {
        await page.waitForTimeout(100);
      }
      expect(await screenInfo()).to.not.be.null;
      await page.waitForSelector('#wikiNotice', { state: 'hidden' });
      return { code, wiki, screen: await panelPage('outbox.html') };
    }

    // Typed into the edit page's text box, as the user types (real input
    // events: the page may then ask before it is left)
    async function typeInWiki(text) {
      await app.evaluate(async ({ BrowserWindow, WebContentsView }, typed) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
          child.webContents.getURL().startsWith('http://127.0.0.1:'));
        view.webContents.focus();
        await view.webContents.executeJavaScript("document.getElementById('wpTextbox1').focus(); document.getElementById('wpTextbox1').setSelectionRange(0, 0)");
        // A key pressed (not a character alone) gives the page the user's
        // activation, which a beforeunload question needs
        for (const keyCode of typed) {
          view.webContents.sendInputEvent({ type: 'keyDown', keyCode });
          view.webContents.sendInputEvent({ type: 'char', keyCode });
          view.webContents.sendInputEvent({ type: 'keyUp', keyCode });
        }
        await new Promise(resolve => setTimeout(resolve, 300));
      }, text);
    }

    it('should ask before the bar leaves an edit page whose text was changed, and leave only when told to', async function() {
      const { wiki } = await openResolveForm();
      await typeInWiki('שינוי ');
      expect((await wiki("document.getElementById('wpTextbox1').value")).result).to.match(/^שינוי /);
      // Stay: the form stays, and so does the resolution
      await page.click('#wikiHomeBtn');
      for (let i = 0; i < 50 && (await app.evaluate(() => global.syncMessages.length)) === 0; i++) {
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(500);
      expect((await app.evaluate(() => global.syncMessages)).map(message => message.message)).to.deep.equal(['לצאת מהדף בלי לשמור?']);
      expect((await wiki()).url).to.match(/action=submit$/);
      expect(await page.isVisible('#wikiNotice')).to.be.true;
      // Leave: the main page, the resolution over, nothing saved or uploaded
      await app.evaluate(() => global.syncAnswers.push(0));
      await page.click('#wikiHomeBtn');
      await page.waitForSelector('#wikiNotice', { state: 'hidden' });
      expect((await wiki()).url).to.not.include('action=submit');
      expect(await app.evaluate(() => global.syncMessages.length)).to.equal(2);
      expect(await screenInfo()).to.be.null;
      expect(site.edits).to.deep.equal([]);
    });

    it('should save, upload nothing and say nothing when "save and upload" is pressed on a form whose resolution is over', async function() {
      const { wiki } = await openResolveForm();
      // The page leaves the form within itself (history.pushState, as
      // VisualEditor does): the resolution is over, the form still shown
      await wiki("history.pushState(null, '', location.pathname + '?title=x')");
      await page.waitForSelector('#wikiNotice', { state: 'hidden' });
      await wiki("document.getElementById('hamichlolUpload').click()");
      // Saved: the page, without the app's parameter. With no resolution in
      // progress the app says nothing (the review of 7e7bcb2: a page's
      // script could otherwise open the screen at will)
      let shown = null;
      for (let i = 0; i < 100 && !(shown && /title=/.test(shown.url) && !/action=submit/.test(shown.url)); i++) {
        await page.waitForTimeout(100);
        shown = await wiki();
      }
      expect(shown.url).to.not.include('hamichlolUploaded').and.to.not.include('hamichlolSaved');
      await page.waitForTimeout(1000);
      // The screen may open all the same: the scan after the resolution
      // ended may already see the save (an edit saved opens it). It says
      // nothing of "save and upload"
      if (await screenInfo()) {
        const screen = await panelPage('outbox.html');
        expect(await screen.textContent('#problemNotice')).to.not.match(/לא הועלה/);
      }
      expect(site.edits).to.deep.equal([]);
      expect((await app.evaluate(() => global.messages)).filter(message => message.title === 'העלאה לאתר המכלול')).to.deep.equal([]);
    });

    // The app's question before an upload of the experiments page
    const uploadQuestions = async () => (await app.evaluate(() => global.messages)).filter(message => message.title === 'העלאה לאתר המכלול')
      .map(message => [message.message, message.detail, message.buttons]);
    // A save from the form in place of MediaWiki's conflict screen replaces
    // the site's text (the owner's decision, 14 December 2026): the question says so
    const ASKED = [['להעלות עריכה אחת לאתר המכלול?', `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט שבאתר יוחלף בטקסט שנשמר בוויקי המקומי, ושינויים שנעשו באתר ואינם בו יימחקו.\n\n${EXPERIMENTS}`, ['העלה', 'ביטול']]];

    it('should go back to the screen after "save" in the edit page, the edit chosen, upload nothing, and ask as after "save and upload" when it is uploaded from there', async function() {
      const { screen, wiki } = await resolveExperiments('wpSave');
      await screen.waitForSelector(`.entry[data-title="${EXPERIMENTS}"] input:not(:disabled)`);
      expect(await screen.$eval(`.entry[data-title="${EXPERIMENTS}"] input`, box => box.checked)).to.be.true;
      expect(await screen.isDisabled('#uploadBtn')).to.be.false;
      await page.waitForTimeout(500);
      expect(site.edits).to.deep.equal([]);
      expect(await uploadQuestions()).to.deep.equal([]);
      expect((await wiki()).url).to.not.include('hamichlolSaved');
      const kept = JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-outbox.json'), 'utf8'));
      expect(kept.entries[EXPERIMENTS]).to.deep.include({ status: 'pending', base: { rev: 7005, timestamp: '2026-12-06T09:00:00Z' } });
      // The kind of the form saved from, kept with the edit (the review of d4bfadd)
      expect(kept.resolved[String(kept.entries[EXPERIMENTS].pageId)]).to.deep.equal({ kind: 'replace' });
      // Uploaded from the screen: the question says that the site's text is replaced
      await screen.click('#uploadBtn');
      await screen.waitForFunction(() => /הועלתה/.test(document.getElementById('resultList').textContent));
      expect(await uploadQuestions()).to.deep.equal(ASKED);
      expect(site.edits.map(edit => [edit.title, edit.baserevid])).to.deep.equal([[EXPERIMENTS, '7005']]);
    });

    it('should upload the edit saved with "save and upload" in the edit page, on the site\'s revision, after the app\'s question', async function() {
      const { code, wiki, screen } = await resolveExperiments('hamichlolUpload');
      await screen.waitForFunction(() => /הועלתה/.test(document.getElementById('resultList').textContent));
      expect(site.edits.map(edit => [edit.title, edit.text, edit.baserevid])).to.deep.equal([[EXPERIMENTS, 'ניסוי באתר\nשורה שנוספה בוויקי המקומי', '7005']]);
      // Asked once, as an upload from the screen
      expect(await uploadQuestions()).to.deep.equal(ASKED);
      // The address with the code was never kept, nor shown
      const after = await wiki();
      expect(after.url).to.not.include(code);
      expect(after.history.join('\n')).to.not.include(code);
      expect(await page.textContent('#wikiBar')).to.not.include(code);
    });

    it('should say after TwoColConflict\'s screen that the text goes up as saved there, and upload it', async function() {
      const { screen } = await resolveExperiments('hamichlolUpload', { FAKE_PHP_CONFLICT_SCREEN: 'columns' });
      await screen.waitForFunction(() => /הועלתה/.test(document.getElementById('resultList').textContent));
      expect(await uploadQuestions()).to.deep.equal([['להעלות עריכה אחת לאתר המכלול?',
        `העריכות יעלו לאתר בשם המשתמש מוטי בוט, ויופיעו בו מיד. הטקסט יעלה כפי שנשמר: שורות מהטקסט שבאתר שלא נבחרו במסך ההתנגשות לא יישארו באתר.\n\n${EXPERIMENTS}`, ['העלה', 'ביטול']]]);
      expect(site.edits.map(edit => [edit.title, edit.baserevid])).to.deep.equal([[EXPERIMENTS, '7005']]);
    });

    it('should upload nothing when the question after "save and upload" is declined, and leave the edit waiting on the screen', async function() {
      const { code, wiki } = await openResolveForm();
      await app.evaluate(() => global.messageAnswers.push(1));
      await wiki("document.getElementById('hamichlolUpload').click()");
      for (let i = 0; i < 150 && !(await screenInfo()); i++) {
        await page.waitForTimeout(100);
      }
      const screen = await panelPage('outbox.html');
      await screen.waitForSelector(`.entry[data-title="${EXPERIMENTS}"] input:not(:disabled)`);
      expect(await uploadQuestions()).to.deep.equal(ASKED);
      expect(await screen.$eval(`.entry[data-title="${EXPERIMENTS}"] input`, box => box.checked)).to.be.true;
      expect(await screen.isDisabled('#uploadBtn')).to.be.false;
      expect(await screen.textContent('#problemNotice')).to.not.match(/לא הועלה/);
      await page.waitForTimeout(500);
      expect(site.edits).to.deep.equal([]);
      const kept = JSON.parse(fs.readFileSync(path.join(dataDir, 'sync-outbox.json'), 'utf8')).entries[EXPERIMENTS];
      expect(kept).to.deep.include({ status: 'pending', base: { rev: 7005, timestamp: '2026-12-06T09:00:00Z' } });
      expect((await wiki()).history.join('\n')).to.not.include(code);
    });

    it('should refuse service workers to the pages of the wiki', async function() {
      await launch(env(), [RESOLVE]);
      await startWithEdits();
      await page.waitForFunction(() => document.body.classList.contains('wiki-mode'));
      const script = '/index.php?title=MediaWiki:Sw.js&action=raw&ctype=text/javascript';
      const attempt = await app.evaluate(async ({ BrowserWindow, WebContentsView }, url) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child instanceof WebContentsView &&
          child.webContents.getURL().startsWith('http://127.0.0.1:'));
        return view.webContents.executeJavaScript(`(async () => {
          // The script itself can be had (served as JavaScript)
          const fetched = await fetch(${JSON.stringify(url)});
          const type = fetched.headers.get('content-type');
          let registered;
          try {
            await navigator.serviceWorker.register(${JSON.stringify(url)}, { scope: '/' });
            registered = 'registered';
          } catch (error) {
            registered = 'refused';
          }
          return { status: fetched.status, type, registered, workers: (await navigator.serviceWorker.getRegistrations()).length };
        })()`);
      }, script);
      expect(attempt).to.deep.equal({ status: 200, type: 'text/javascript; charset=utf-8', registered: 'refused', workers: 0 });
    });

    it('should rebuild a diff from its allowlist alone, whatever it holds', async function() {
      await launch(env(), [RESOLVE]);
      await startWithEdits();
      const screen = await openScreen();
      const hostile = [
        '<tr><td class="diff-marker evil x-diff" data-marker="−" onclick="alert(1)" onmouseover="alert(2)" style="background:url(https://evil.example/)" id="a" title="t" tabindex="1">א</td>' +
          '<td colspan="99" class="diff-deletedline"><div class="evil diff-x" style="position:fixed" id="b"><del class="diffchange" onclick="x()">ב</del></div></td>' +
          '<td colspan="2" class="diff-addedline"><ins class="diffchange-inline" data-x="1">ג</ins><span class="mw-diff-movedpara-left">ד</span></td></tr>',
        '<tr><td><svg onload="alert(1)"><a href="https://evil.example/"><text>ה</text></a></svg><math><mi>ו</mi></math>' +
          '<form action="https://evil.example/"><input name="x" value="ז"><button>ח</button><select><option>ט</option></select><textarea>י</textarea></form>' +
          '<iframe src="https://evil.example/"></iframe><object data="x"></object><embed src="x"><video src="x"></video>' +
          '<a href="javascript:alert(1)">כ</a><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/s.css"><meta http-equiv="refresh" content="0">' +
          '<template><img src="x"></template><noscript><img src="x"></noscript><img src="x" onerror="alert(1)"></td>' +
          '<td data-marker="<b>ל</b>" colspan="1">מ</td><td data-marker="+">נ</td></tr>'
      ].join('');
      const result = await screen.evaluate(html => {
        const { table, rows } = window.OutboxDiff.diffTable(html);
        const holder = document.createElement('div');
        holder.id = 'sanitizerCheck';
        holder.append(table);
        document.body.append(holder);
        const empty = window.OutboxDiff.diffTable('');
        const broken = window.OutboxDiff.diffTable('<div>לא שורות</div><p>');
        return { rows, text: table.tBodies[0].textContent, emptyRows: empty.rows, brokenRows: broken.rows, cells: [...table.tBodies[0].querySelectorAll('td')].map(cell => cell.outerHTML) };
      }, hostile);
      expect(await foreignMarkup(screen, '#sanitizerCheck')).to.deep.equal([]);
      expect(result.rows).to.equal(2);
      // Text stays text; the markup of a marker too; what the dropped elements held is gone
      expect(result.text).to.include('א').and.to.include('ב').and.to.include('ג').and.to.include('ד').and.to.include('כ').and.to.include('מ');
      expect(result.text).to.not.include('<b>');
      expect(result.cells).to.include('<td>+נ</td>');
      expect(result.cells[0]).to.equal('<td class="diff-marker">−א</td>');
      expect(result.cells[1]).to.equal('<td class="diff-deletedline"><div class="diff-x"><del class="diffchange">ב</del></div></td>');
      for (const gone of ['ה', 'ו', 'ז', 'ח', 'ט', 'י']) {
        expect(result.text, gone).to.not.include(gone);
      }
      expect(await screen.$$('#sanitizerCheck svg, #sanitizerCheck math, #sanitizerCheck form, #sanitizerCheck iframe, #sanitizerCheck a, #sanitizerCheck img')).to.have.lengthOf(0);
      // No rows: the screen says there is nothing to show, not an empty table
      expect([result.emptyRows, result.brokenRows]).to.deep.equal([0, 0]);
    });

    it('should take pictures of the screen for people to see', async function() {
      if (!SCREENS) {
        // Only when asked for, into the folder named
        this.skip();
      }
      // Sharper than the screen of the tests, and a window that fits it
      await launch(env(), [RESOLVE, '--force-device-scale-factor=1.5']);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1060, 650));
      await startWithEdits();
      const screen = await openScreen();
      await screen.click('.entry[data-title="ירושלים"]');
      await screen.waitForSelector('table.diff td.diff-addedline');
      await saveScreenshot('1-list-and-diff');
      await screen.click('#loginBtn');
      await screen.waitForSelector('#blockedNotice', { state: 'hidden' });
      await screen.check(`.entry[data-title="${EXPERIMENTS}"] input`);
      await screen.click(`.entry[data-title="${EXPERIMENTS}"]`);
      await screen.waitForSelector('table.diff td.diff-addedline');
      await saveScreenshot('2-chosen-before-upload');
      await screen.click('#uploadBtn');
      await screen.waitForFunction(() => /הועלתה/.test(document.getElementById('resultList').textContent));
      await saveScreenshot('3-upload-result');
      await screen.click('.entry[data-title="תל אביב"]');
      await screen.waitForSelector('table.diff td.diff-addedline');
      await saveScreenshot('4-conflict');
      expect(fs.readdirSync(SCREENS)).to.include.members(['1-list-and-diff.png', '2-chosen-before-upload.png', '3-upload-result.png', '4-conflict.png']);
    });
  });

  describe('First run', function() {
    it('should show only the first step', async function() {
      expect(await visibleSteps()).to.deep.equal(['step1']);
      expect(await status()).to.include('ממתין להתקנה');
      expect(await wikiMode()).to.be.false;
      expect(await page.isVisible('#wikiBar')).to.be.false;
      expect(await viewInfo()).to.be.null;
    });

    it('should mark the current step in the step indicator', async function() {
      const current = () => page.$eval('#stepper [aria-current=step]', item => item.dataset.step);
      expect(await current()).to.equal('1');
      await download();
      expect(await current()).to.equal('2');
      expect(await page.$eval('#stepper li[data-step="1"]', item => item.classList.contains('done'))).to.be.true;
    });

    it('should have a Hebrew menu instead of the default one', async function() {
      const labels = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map(item => item.label));
      expect(labels).to.include.members(['שרתים', 'ויקי', 'סנכרון', 'תצוגה', 'עריכה', 'עזרה']);
      expect(await menuItem('start')).to.include({ enabled: false });
      expect(await menuItem('syncSite')).to.include({ enabled: false });
      expect(await menuItem('importFile')).to.include({ enabled: false });
    });

    it('should be a right-to-left Hebrew page', async function() {
      expect(await page.getAttribute('html', 'dir')).to.equal('rtl');
      expect(await page.getAttribute('html', 'lang')).to.equal('he');
      expect(await page.title()).to.equal('המכלול אופליין');
    });

    it('should list the three components and what will happen with each', async function() {
      const items = await page.$$eval('#toolsList li', elements => elements.map(element => element.textContent));

      const names = await page.$$eval('#toolsList li strong', elements => elements.map(element => element.textContent));

      expect(items).to.have.lengthOf(3);
      expect(names[0]).to.equal('PHP');
      expect(names[1]).to.match(/^(MariaDB|MySQL)$/);
      expect(names[2]).to.equal('MediaWiki');
      for (const item of items) {
        expect(item).to.match(/תורד גרסה \d|כבר הורדה|שמותקנת במחשב|לא נמצא במחשב/);
      }
    });

    it('should move to the settings form after the servers are ready', async function() {
      await download();

      expect(await visibleSteps()).to.deep.equal(['step2']);
      expect(await status()).to.include('יש להגדיר את MediaWiki');
    });
  });

  describe('Settings form', function() {
    beforeEach(download);

    it('should offer sensible names and never a default password', async function() {
      expect(await page.inputValue('#dbName')).to.equal('wikidb');
      expect(await page.inputValue('#dbUser')).to.equal('wikiuser');
      expect(await page.inputValue('#wikiName')).to.equal('המכלול אופליין');
      expect(await page.inputValue('#adminUser')).to.equal('admin');
      expect(await page.inputValue('#dbPassword')).to.equal('');
      expect(await page.inputValue('#adminPassword')).to.equal('');
      expect(await page.getAttribute('#dbPassword', 'type')).to.equal('password');
      expect(await page.getAttribute('#adminPassword', 'type')).to.equal('password');
    });

    it('should not submit while a required field is empty', async function() {
      await page.click('#wikiSetupForm button[type=submit]');
      await page.waitForTimeout(300);

      expect(await visibleSteps()).to.deep.equal(['step2']);
      expect(await page.$eval('#wikiSetupForm', form => form.checkValidity())).to.be.false;
    });

    const passwordRules = () => page.$$eval('#adminPasswordRules li', items =>
      Object.fromEntries(items.map(item => [item.dataset.rule, item.className])));
    const waitForRule = (id, className) => page.waitForFunction(([rule, expected]) => {
      const item = document.querySelector(`#adminPasswordRules li[data-rule="${rule}"]`);
      return item && item.className === expected;
    }, [id, className]);

    it('should not accept an administrator password shorter than ten characters', async function() {
      await fillForm({ adminPassword: 'short' });
      await waitForRule('minLength', 'fail');
      await page.click('#wikiSetupForm button[type=submit]');
      await page.waitForTimeout(300);

      expect(await visibleSteps()).to.deep.equal(['step2']);
      expect(await page.$eval('#adminPassword', input => input.validity.customError)).to.be.true;
      expect(await page.$eval('#adminPassword', input => input.validationMessage)).to.include('10');
    });

    it('should show the password rules while typing', async function() {
      expect(Object.values(await passwordRules())).to.not.be.empty;

      await page.fill('#adminPassword', 'admin');
      await waitForRule('minLength', 'fail');
      expect(await passwordRules()).to.include({ minLength: 'fail', notInUsername: 'fail' });

      await page.fill('#adminPassword', ADMIN_PASSWORD);
      await waitForRule('minLength', 'ok');
      expect(await passwordRules()).to.deep.equal({ minLength: 'ok', notInUsername: 'ok', notDefault: 'ok', notCommon: 'ok' });
      expect(await page.$eval('#adminPassword', input => input.validity.valid)).to.be.true;
    });

    it('should refuse a password from MediaWiki\'s list of common passwords', async function() {
      await fillForm({ adminPassword: 'qwertyuiop' });
      await waitForRule('notCommon', 'fail');
      await page.click('#wikiSetupForm button[type=submit]');
      await page.waitForTimeout(300);

      expect(await visibleSteps()).to.deep.equal(['step2']);
      expect(await page.$eval('#adminPassword', input => input.validationMessage)).to.include('נפוצות');
    });

    it('should refuse a password that is part of the user name', async function() {
      await fillForm({ adminUser: 'Administrator1', adminPassword: 'administrator' });
      await waitForRule('notInUsername', 'fail');
      expect(await page.$eval('#adminPassword', input => input.validity.valid)).to.be.false;
    });

    it('should refuse user names MediaWiki cannot create, and say how a name is stored', async function() {
      await page.fill('#adminUser', 'admin@site');
      await page.waitForFunction(() => document.getElementById('adminUserHint').textContent.includes('@'));
      expect(await page.$eval('#adminUser', input => input.validity.customError)).to.be.true;

      await page.fill('#adminUser', 'wiki admin');
      await page.waitForFunction(() => document.getElementById('adminUserHint').textContent.includes('Wiki admin'));
      expect(await page.$eval('#adminUser', input => input.validity.valid)).to.be.true;
    });

    it('should show and hide the password on request', async function() {
      await page.fill('#adminPassword', ADMIN_PASSWORD);
      const toggle = '.toggle-password[data-target="adminPassword"]';

      await page.click(toggle);
      expect(await page.getAttribute('#adminPassword', 'type')).to.equal('text');
      expect(await page.getAttribute(toggle, 'aria-pressed')).to.equal('true');

      await page.click(toggle);
      expect(await page.getAttribute('#adminPassword', 'type')).to.equal('password');
      expect(await page.inputValue('#adminPassword')).to.equal(ADMIN_PASSWORD);
    });

    it('should not accept database names with spaces, hyphens or Hebrew letters', async function() {
      for (const name of ['wiki db', 'wiki-db', 'ויקי']) {
        await fillForm({ dbName: name });
        expect(await page.$eval('#dbName', input => input.validity.patternMismatch), name).to.be.true;
      }
      await fillForm({ dbName: 'wiki_db_2' });
      expect(await page.$eval('#dbName', input => input.validity.valid)).to.be.true;
    });

    it('should not accept a database user name longer than 32 characters', async function() {
      await fillForm({ dbUser: 'u'.repeat(33) });
      expect(await page.$eval('#dbUser', input => input.validity.patternMismatch)).to.be.true;

      await fillForm({ dbUser: 'u'.repeat(32) });
      expect(await page.$eval('#dbUser', input => input.validity.valid)).to.be.true;
    });

    it('should show the reason when the app rejects the settings, and allow a new attempt', async function() {
      // "mysql" passes the form's own pattern but is refused by the app
      await fillForm({ dbName: 'mysql' });
      await page.click('#wikiSetupForm button[type=submit]');
      await page.waitForFunction(() => document.getElementById('status').textContent.includes('שגיאה'));

      expect(await status()).to.include('mysql');
      // Shown as an error, not as an ordinary status
      expect(await page.getAttribute('#status', 'class')).to.include('error');
      expect(await visibleSteps()).to.deep.equal(['step2']);
      expect(await page.isEnabled('#wikiSetupForm button[type=submit]')).to.be.true;

      await fillForm({ dbName: 'wikidb' });
      await page.click('#wikiSetupForm button[type=submit]');
      await waitForStep('step3');
    });

    it('should move to the last step and clear the passwords after installing', async function() {
      await install();

      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await status()).to.include('אפשר להפעיל את השרתים');
      expect(await page.inputValue('#dbPassword')).to.equal('');
      expect(await page.inputValue('#adminPassword')).to.equal('');
    });

    it('should write the settings that were typed', async function() {
      await fillForm({ dbName: 'my_wiki', wikiName: "המכלול של 'בדיקה'" });
      await page.click('#wikiSetupForm button[type=submit]');
      await waitForStep('step3');

      const settings = fs.readFileSync(path.join(dataDir, 'mediawiki', 'LocalSettings.php'), 'utf8');
      expect(settings).to.include("$wgDBname = 'my_wiki';");
      expect(settings).to.include("$wgLanguageCode = 'he';");
      expect(settings).to.include("$wgSitename = 'המכלול של \\'בדיקה\\'';");
    });
  });

  describe('Running the servers', function() {
    beforeEach(async function() {
      await download();
      await install();
    });

    it('should offer only "start" before the servers run', async function() {
      expect(await page.isEnabled('#startServersBtn')).to.be.true;
      expect(await page.isEnabled('#stopServersBtn')).to.be.false;
      expect(await menuItem('start')).to.include({ enabled: true });
      expect(await menuItem('stop')).to.include({ enabled: false });
    });

    it('should show the wiki across the whole window once started', async function() {
      await page.click('#startServersBtn');
      const info = await wikiView();

      expect(info.heading).to.equal('המכלול אופליין - אתר בדיקה');
      // The setup screen is gone; only the slim bar remains above the wiki
      expect(await visibleSteps()).to.deep.equal([]);
      expect(await page.isVisible('#status')).to.be.false;
      expect(await page.isVisible('#wikiBar')).to.be.true;
      const barHeight = await page.$eval('#wikiBar', bar => bar.getBoundingClientRect().height);
      const [width, height] = info.contentSize;
      expect(info.bounds).to.deep.equal({ x: 0, y: barHeight, width, height: height - barHeight });
      expect(height - barHeight).to.be.above(height * 0.9);

      expect(await page.textContent('#serversIndicator')).to.include('השרתים פועלים');
      expect(await page.isEnabled('#startServersBtn')).to.be.false;
      expect(await page.isEnabled('#stopServersBtn')).to.be.true;
      expect(await menuItem('stop')).to.include({ enabled: true });
      expect(await menuItem('wikiHome')).to.include({ enabled: true });
    });

    it('should keep filling the window when it is resized', async function() {
      await page.click('#startServersBtn');
      await wikiView();
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 640));
      await page.waitForTimeout(500);

      const info = await viewInfo();
      const [width, height] = info.contentSize;
      expect(info.bounds).to.deep.equal({ x: 0, y: 48, width, height: height - 48 });
    });

    it('should load the wiki from this computer only, in a page without Node access', async function() {
      await page.click('#startServersBtn');
      const info = await wikiView();

      expect(info.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(info.preferences).to.include({ nodeIntegration: false, contextIsolation: true, sandbox: true });
      expect(await inWiki('typeof require')).to.equal('undefined');
      expect(await inWiki("document.documentElement.lang")).to.equal('he');
    });

    it('should follow links inside the wiki and go back from the bar', async function() {
      await page.click('#startServersBtn');
      const { url } = await wikiView();

      await inWiki("document.getElementById('internal-link').click()");
      const other = await wikiView(info => info.url.includes('title=Test'));
      expect(other.heading).to.equal('דף בדיקה');
      await page.waitForFunction(() => !document.getElementById('wikiBackBtn').disabled);

      await page.click('#wikiBackBtn');
      expect((await wikiView(info => info.url === url)).heading).to.include('אתר בדיקה');
    });

    it('should open other sites in the system browser, not in the app', async function() {
      await page.click('#startServersBtn');
      const { url } = await wikiView();
      await captureExternalLinks();

      await inWiki("document.getElementById('external-link').click()");
      await inWiki("document.getElementById('new-window-link').click()");
      await page.waitForTimeout(500);

      expect(await openedExternally()).to.deep.equal(['https://www.example.org/', 'https://www.example.org/new']);
      expect((await viewInfo()).url).to.equal(url);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).to.equal(1);
    });

    it('should go back to the setup screen and allow a restart after stopping', async function() {
      await page.click('#startServersBtn');
      const { url } = await wikiView();

      await page.click('#stopServersBtn');
      await page.waitForFunction(() => document.getElementById('status').textContent.includes('אפשר להפעיל'));

      expect(await wikiMode()).to.be.false;
      expect(await viewInfo()).to.be.null;
      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await page.isEnabled('#startServersBtn')).to.be.true;
      expect(await page.isEnabled('#stopServersBtn')).to.be.false;
      expect(await fetch(url).then(() => 'up', () => 'down')).to.equal('down');

      await page.click('#startServersBtn');
      expect((await wikiView()).heading).to.include('אתר בדיקה');
    });

    it('should be controlled from the menu as well, keeping the window in step', async function() {
      await clickMenuItem('start');
      await wikiView();
      expect(await page.isEnabled('#stopServersBtn')).to.be.true;

      await clickMenuItem('restart');
      await page.waitForFunction(() => !document.getElementById('stopServersBtn').disabled);
      expect((await wikiView()).heading).to.include('אתר בדיקה');

      await clickMenuItem('stop');
      await page.waitForFunction(() => !document.body.classList.contains('wiki-mode'));
      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await menuItem('start')).to.include({ enabled: true });
    });

    it('should show a failed stop in the bar while the wiki stays open', async function() {
      await page.click('#startServersBtn');
      const { url } = await wikiView();
      const indicator = '#serversIndicator';
      const MESSAGE = 'Failed to stop PHP (pid 12345): the process did not exit within 10 seconds';
      expect(await page.getAttribute(indicator, 'class')).to.include('running');

      // The next stop fails before the servers are down, as when a server
      // process survives being killed (main.js looks stopServers up on the
      // server manager at each call)
      await app.evaluate((electron, [file, message]) => {
        const serverManager = process.mainModule.require(file);
        const { stopServers } = serverManager;
        serverManager.stopServers = async () => {
          serverManager.stopServers = stopServers;
          throw new Error(message);
        };
      }, [SERVER_MANAGER, MESSAGE]);
      await page.click('#stopServersBtn');
      await page.waitForFunction(() => document.getElementById('serversIndicator').classList.contains('error'));

      // Reported in the bar, the only part of the page the wiki leaves visible
      expect(await page.isVisible(indicator)).to.be.true;
      expect(await page.isVisible('#status')).to.be.false;
      const shown = await page.textContent(indicator);
      expect(shown).to.include('הכיבוי נכשל').and.include(MESSAGE);
      expect(shown).to.not.include('השרתים פועלים');
      expect(await page.getAttribute(indicator, 'title')).to.equal(`שגיאה בכיבוי השרתים: ${MESSAGE}`);
      expect(await page.getAttribute(indicator, 'role')).to.equal('alert');
      // The servers and the wiki are still there, and can be stopped again
      expect(await wikiMode()).to.be.true;
      expect((await viewInfo()).url).to.equal(url);
      expect(await page.isEnabled('#stopServersBtn')).to.be.true;
      // The bar keeps its height
      expect(await page.$eval('#wikiBar', bar => bar.getBoundingClientRect().height)).to.equal(48);

      // At the smallest window size the message is cut short, not wrapped
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 560));
      await page.waitForFunction(() => window.innerWidth <= 760);
      const layout = await page.evaluate(() => {
        const bar = document.getElementById('wikiBar');
        const text = document.getElementById('serversIndicatorText');
        const message = text.querySelector('.bar-status-detail');
        const stopButton = document.getElementById('stopServersBtn');
        const stop = stopButton.getBoundingClientRect();
        return {
          barHeight: bar.getBoundingClientRect().height,
          textHeight: text.getBoundingClientRect().height,
          stopHeight: stop.height,
          truncated: message.scrollWidth > message.clientWidth,
          stopInside: stop.left >= 0 && stop.right <= window.innerWidth,
          overflows: bar.scrollWidth > bar.clientWidth
        };
      });
      expect(layout).to.deep.include({ barHeight: 48, truncated: true, stopInside: true, overflows: false });
      // One line each: neither the message nor the stop button wraps
      expect(layout.textHeight).to.be.below(24);
      expect(layout.stopHeight).to.equal(32);

      // A stop that works clears the error and returns to the setup screen
      await page.click('#stopServersBtn');
      await page.waitForFunction(() => !document.body.classList.contains('wiki-mode'));
      expect(await viewInfo()).to.be.null;
      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await status()).to.include('אפשר להפעיל');
      expect(await page.getAttribute('#status', 'class')).to.not.include('error');

      // And the next start shows the plain "running" pill again
      await page.click('#startServersBtn');
      await wikiView();
      expect(await page.getAttribute(indicator, 'class')).to.include('running');
      expect(await page.textContent(indicator)).to.include('השרתים פועלים');
      expect(await page.getAttribute(indicator, 'role')).to.equal('status');
    });

    it('should show a stop or restart in progress in the bar', async function() {
      await page.click('#startServersBtn');
      await wikiView();

      // Hold the next stop until the test lets it go
      await app.evaluate((electron, file) => {
        const serverManager = process.mainModule.require(file);
        const { stopServers } = serverManager;
        serverManager.stopServers = async () => {
          serverManager.stopServers = stopServers;
          await new Promise(resolve => { global.releaseStop = resolve; });
          return stopServers();
        };
      }, SERVER_MANAGER);
      await clickMenuItem('restart');
      await page.waitForFunction(() => document.getElementById('serversIndicator').classList.contains('busy'));
      expect(await page.textContent('#serversIndicator')).to.include('מפעיל מחדש את השרתים');
      expect(await page.isVisible('#serversIndicator .spinner')).to.be.true;
      expect(await page.isEnabled('#stopServersBtn')).to.be.false;

      await app.evaluate(() => global.releaseStop());
      await page.waitForFunction(() => document.getElementById('serversIndicator').classList.contains('running'));
      expect((await wikiView()).heading).to.include('אתר בדיקה');
      expect(await page.textContent('#serversIndicator')).to.include('השרתים פועלים');
    });

    it('should stop the servers when the app is closed', async function() {
      await page.click('#startServersBtn');
      const { url } = await wikiView();
      expect((await fetch(url)).status).to.equal(200);

      await close();

      expect(await fetch(url).then(() => 'up', () => 'down')).to.equal('down');
    });
  });

  describe('Starting the app again', function() {
    it('should resume at the settings form when only the servers were set up', async function() {
      await download();
      await close();
      await launch();

      expect(await visibleSteps()).to.deep.equal(['step2']);
    });

    it('should resume at the last step when the wiki is installed', async function() {
      await download();
      await install();
      await close();
      await launch();

      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await status()).to.include('אפשר להפעיל את השרתים');
      expect(await page.isEnabled('#startServersBtn')).to.be.true;
    });

    it('should offer to upgrade a wiki installed with an older MediaWiki, and upgrade it', async function() {
      await download();
      await install();
      expect(await page.isVisible('#upgradeNotice')).to.be.false;
      // As if the wiki had been installed by an earlier version of the app
      const defines = path.join(dataDir, 'mediawiki', 'includes', 'Defines.php');
      fs.mkdirSync(path.dirname(defines), { recursive: true });
      fs.writeFileSync(defines, "<?php\ndefine( 'MW_VERSION', '1.43.11' );\n");
      await close();
      await launch();

      const { DOWNLOADS } = require('../../src/versions');
      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await page.isVisible('#upgradeNotice')).to.be.true;
      expect(await page.textContent('#upgradeText')).to.include('1.43.11').and.to.include(DOWNLOADS.mediawiki.version);
      expect(await menuItem('upgrade')).to.include({ enabled: true });

      await page.click('#upgradeBtn');
      await page.waitForSelector('#upgradeNotice', { state: 'hidden' });
      expect(await menuItem('upgrade')).to.include({ enabled: false });
      expect(fs.readFileSync(defines, 'utf8')).to.include(DOWNLOADS.mediawiki.version);
      expect(await page.isEnabled('#startServersBtn')).to.be.true;
    });

    it('should say when sync is blocked by a failed update of the settings, without reporting a failed start', async function() {
      await download();
      await install();
      expect(await page.isVisible('#syncNotice')).to.be.false;
      // As the server manager records a failed update (dev mode never runs one)
      fs.writeFileSync(path.join(dataDir, 'mediawiki', 'HamichlolSettings.failed.json'), JSON.stringify({
        settings: 'abc', since: '2026-11-01T10:00:00.000Z', failedAt: '2026-11-01T10:00:00.000Z',
        error: 'עדכון מסד הנתונים של MediaWiki (update.php) נכשל.\nError 4161: Unknown data type'
      }));
      await close();
      await launch();

      // The setup screen: a warning with the reason, and a way to try again
      expect(await page.isVisible('#syncNotice')).to.be.true;
      const notice = await page.textContent('#syncNotice');
      expect(notice).to.include('נכשל').and.include('הוחזר למצבו הקודם').and.include('הסנכרון עם אתר המכלול חסום')
        .and.include('Unknown data type');
      expect(await page.isVisible('#retrySettingsBtn')).to.be.true;
      expect(await page.getAttribute('#status', 'class')).to.not.include('error');
      expect(await menuItem('retrySettings')).to.include({ enabled: true });

      // The wiki starts as usual; the bar says sync is blocked, not that the start failed
      await page.click('#startServersBtn');
      await wikiView();
      const indicator = '#serversIndicator';
      await page.waitForFunction(() => document.getElementById('serversIndicator').classList.contains('warning'));
      const shown = await page.textContent(indicator);
      expect(shown).to.include('הסנכרון חסום').and.include('עדכון ההגדרות של הוויקי נכשל');
      expect(shown).to.not.include('נכשלה');
      expect(await page.getAttribute(indicator, 'class')).to.not.include('error');
      expect(await page.getAttribute(indicator, 'role')).to.equal('status');
      expect(await page.getAttribute(indicator, 'title')).to.include('הוחזר למצבו הקודם')
        .and.include('הסנכרון עם אתר המכלול חסום').and.include('Unknown data type');
      expect(await page.$eval('#wikiBar', bar => bar.getBoundingClientRect().height)).to.equal(48);

      // Trying again from the menu (in dev mode it simply succeeds)
      await clickMenuItem('retrySettings');
      await page.waitForFunction(() => document.getElementById('serversIndicator').classList.contains('running'));
      await wikiView();
      expect(await page.textContent(indicator)).to.include('השרתים פועלים');
      expect(await menuItem('retrySettings')).to.be.null;
      expect(fs.existsSync(path.join(dataDir, 'mediawiki', 'HamichlolSettings.failed.json'))).to.be.false;
    });

    it('should not keep the servers running across a restart', async function() {
      await download();
      await install();
      await page.click('#startServersBtn');
      await wikiView();
      await close();
      await launch();

      expect(await wikiMode()).to.be.false;
      expect(await viewInfo()).to.be.null;
      expect(await visibleSteps()).to.deep.equal(['step3']);
      expect(await page.isEnabled('#stopServersBtn')).to.be.false;
    });

    it('should keep separate data folders completely apart', async function() {
      await download();
      await install();
      await close();

      const first = dataDir;
      dataDir = makeTempDir('e2e-other');
      try {
        await launch();
        expect(await visibleSteps()).to.deep.equal(['step1']);
      } finally {
        await close();
        removeDir(first);
      }
    });
  });
});
