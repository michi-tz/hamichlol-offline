// The wiki, shown in a WebContentsView that fills the main window below the
// slim bar of the app page.
//
// The wiki is not shown in an <iframe> of the app page: MediaWiki forbids
// framing its edit pages (X-Frame-Options), and the app page has Node access,
// which wiki content must never share. The view is sandboxed, has no Node
// access and only ever shows this computer's wiki; any other address opens in
// the system browser.

const { WebContentsView, shell } = require('electron');

// Height of the bar the app page shows above the wiki (see #wikiBar in index.html)
const WIKI_BAR_HEIGHT = 48;

// Wiki cookies (logins) are kept apart from the app page and survive restarts
const WIKI_PARTITION = 'persist:wiki';

// Chromium's error code for a load that was replaced by another navigation
const ERR_ABORTED = -3;

function wikiOrigins(port) {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

// Whether `url` is a page of the local wiki served on `port`
function isWikiUrl(url, port) {
  try {
    return wikiOrigins(port).includes(new URL(url).origin);
  } catch (error) {
    return false;
  }
}

// Open a link that leaves the wiki in the system browser. Only web addresses:
// file:, javascript: and custom protocols are never handed to the system.
function openExternally(url) {
  let protocol;
  try {
    protocol = new URL(url).protocol;
  } catch (error) {
    return false;
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    return false;
  }
  shell.openExternal(url).catch(error => console.error(`Could not open ${url}: ${error.message}`));
  return true;
}

// The header Chromium sends with the request of a service worker's script
// (registering or updating one)
const SERVICE_WORKER_HEADER = 'service-worker';

// No service workers for the wiki's session. Any script of a wiki page
// (MediaWiki:Common.js, a gadget, an imported dump: not trusted) could
// register one with scope "/" (MediaWiki serves a page as JavaScript with
// action=raw), and it would then answer the app's own forms in the wiki's
// place: change the text, add the button that uploads, pass the redirect on.
// Clearing the workers before the form did not help: a page still alive
// registered one again (the review of 7e7bcb2, 14 December 2026). The request
// of the worker's script is refused, so register() fails. The wiki needs none.
//
// Electron keeps one listener per webRequest event of a session: nothing else
// in the app listens on this session's onBeforeSendHeaders.
function refuseServiceWorkers(session) {
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders || {};
    const worker = Object.keys(headers).some(name => name.toLowerCase() === SERVICE_WORKER_HEADER);
    callback(worker ? { cancel: true } : { cancel: false });
  });
}

// Each session of the wiki, guarded once: service workers refused, and those
// stored before (by an older version of the app) removed with their caches,
// before any page of the wiki loads. Resolves when done.
const guardedSessions = new WeakMap();
function guardSession(session) {
  if (!session) {
    return Promise.resolve();
  }
  if (!guardedSessions.has(session)) {
    if (session.webRequest) {
      refuseServiceWorkers(session);
    }
    const cleared = session.clearStorageData
      ? Promise.resolve(session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }))
        .catch(error => console.error('Could not remove the service workers of the wiki:', error.message))
      : Promise.resolve();
    guardedSessions.set(session, cleared);
  }
  return guardedSessions.get(session);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

// Hebrew page shown in place of the wiki when it cannot be loaded
function errorPage(homeUrl, description) {
  const html = `<!DOCTYPE html>
<html dir="rtl" lang="he"><head><meta charset="utf-8"><title>הוויקי אינו זמין</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: "Segoe UI", Tahoma, Arial, sans-serif; background: #f4f6fa; color: #1f2937; }
  main { max-width: 460px; padding: 32px; background: #fff; border-radius: 12px; text-align: center;
    box-shadow: 0 1px 3px rgba(15, 23, 42, .08), 0 8px 24px rgba(15, 23, 42, .06); }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { color: #4b5563; line-height: 1.6; margin: 0 0 8px; }
  code { direction: ltr; unicode-bidi: embed; color: #6b7280; font-size: 13px; }
  a { display: inline-block; margin-top: 16px; padding: 9px 22px; border-radius: 8px; background: #1d4ed8;
    color: #fff; text-decoration: none; font-weight: 600; }
</style></head>
<body><main>
  <h1>לא ניתן לטעון את הוויקי</h1>
  <p>ייתכן שהשרתים עדיין עולים, או שהם נעצרו. אפשר לנסות שוב, או לעצור ולהפעיל את השרתים מחדש מתפריט "שרתים".</p>
  <p><code>${escapeHtml(description)}</code></p>
  <a id="retry" href="${escapeHtml(homeUrl)}">נסה שוב</a>
</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

class WikiView {
  // `onChange` is called when the page shown in the view changes (title, history)
  // `onNavigate(url)` when the main frame has gone to another page
  // `onRedirect(event)` when a load is redirected to another page of the wiki
  // (event.url; event.preventDefault() stops the load)
  // `askToLeave()` when the page asks before it is left (its beforeunload: an
  // edit page with changes not saved), whoever navigates; true lets it go
  constructor({ onChange = () => {}, onNavigate = () => {}, onRedirect = () => {}, askToLeave = () => false } = {}) {
    this.window = null;
    this.view = null;
    this.port = null;
    this.onChange = onChange;
    this.onNavigate = onNavigate;
    this.onRedirect = onRedirect;
    this.askToLeave = askToLeave;
    // While a load of load() starts: the page it leaves was submitted already
    this.leaving = false;
    // The address the main frame's current load started at (the request a
    // redirect answers: a form's action, say)
    this.startedUrl = null;
    this.layout = this.layout.bind(this);
  }

  isShown() {
    return this.view !== null;
  }

  homeUrl() {
    return `http://127.0.0.1:${this.port}/`;
  }

  get webContents() {
    return this.view ? this.view.webContents : null;
  }

  // Show the wiki served on `port` in `window`. Does nothing if it already is.
  show(window, port) {
    if (this.view && this.window === window && this.port === port) {
      return;
    }
    this.hide();

    const view = new WebContentsView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition: WIKI_PARTITION
      }
    });
    this.window = window;
    this.view = view;
    this.port = port;

    const contents = view.webContents;
    // The wiki needs no camera, notifications, location, ...
    if (contents.session && contents.session.setPermissionRequestHandler) {
      contents.session.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (isWikiUrl(url, port)) {
        contents.loadURL(url);
      } else {
        openExternally(url);
      }
      return { action: 'deny' };
    });
    // The address is a property of the event (passing it as a second argument
    // is deprecated)
    const keepInside = event => {
      if (!isWikiUrl(event.url, port)) {
        event.preventDefault();
        openExternally(event.url);
      }
    };
    contents.on('will-navigate', keepInside);
    // Electron cancels a navigation the page's beforeunload objects to, with
    // no question (MediaWiki's editWarning does on every edit page whose text
    // was changed: the bar's buttons, links and the app's own loads did
    // nothing there). Asked here as a browser would ask.
    contents.on('did-start-navigation', event => {
      if (this.view === view && event.isMainFrame && !event.isSameDocument) {
        this.startedUrl = event.url;
      }
    });
    contents.on('will-prevent-unload', event => {
      if (this.view === view && (this.leaving || this.askToLeave())) {
        event.preventDefault();
      }
    });
    contents.on('will-redirect', event => {
      if (!isWikiUrl(event.url, port)) {
        keepInside(event);
      } else if (this.view === view) {
        this.onRedirect(event);
      }
    });
    contents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame && errorCode !== ERR_ABORTED && this.view === view) {
        contents.loadURL(errorPage(this.homeUrl(), `${errorDescription} (${errorCode})`));
      }
    });
    contents.on('render-process-gone', (event, details) => {
      if (this.view === view && details.reason !== 'clean-exit') {
        contents.loadURL(errorPage(this.homeUrl(), details.reason));
      }
    });
    for (const event of ['page-title-updated', 'did-navigate', 'did-navigate-in-page']) {
      contents.on(event, () => this.onChange());
    }
    // Also within the page (history.pushState, as VisualEditor does): the
    // address changes without a load
    contents.on('did-navigate', () => {
      if (this.view === view) {
        this.onNavigate(contents.getURL());
      }
    });
    contents.on('did-navigate-in-page', (event, url, isMainFrame) => {
      if (this.view === view && isMainFrame) {
        this.onNavigate(contents.getURL());
      }
    });

    view.setBackgroundColor('#ffffff');
    window.contentView.addChildView(view);
    // A WebContentsView has no automatic resizing: it is placed again
    // whenever the window's size changes
    this.layout();
    window.on('resize', this.layout);
    window.on('enter-full-screen', this.layout);
    window.on('leave-full-screen', this.layout);
    // No page of the wiki before its session is guarded
    guardSession(contents.session).then(() => {
      if (this.view === view && !contents.isDestroyed()) {
        contents.loadURL(this.homeUrl());
      }
    });
    this.onChange();
  }

  // Remove the view and free its page
  hide() {
    const { view, window } = this;
    if (!view) {
      return;
    }
    this.view = null;
    this.window = null;
    this.port = null;
    this.startedUrl = null;
    if (window && !window.isDestroyed()) {
      window.removeListener('resize', this.layout);
      window.removeListener('enter-full-screen', this.layout);
      window.removeListener('leave-full-screen', this.layout);
      window.contentView.removeChildView(view);
    }
    // A removed view does not free its page by itself
    if (!view.webContents.isDestroyed()) {
      view.webContents.close();
    }
    this.onChange();
  }

  // The whole content area of the window below the bar
  layout() {
    if (!this.view || !this.window || this.window.isDestroyed()) {
      return;
    }
    const [width, height] = this.window.getContentSize();
    this.view.setBounds({ x: 0, y: WIKI_BAR_HEIGHT, width, height: Math.max(0, height - WIKI_BAR_HEIGHT) });
  }

  // The local wiki's edit page of `title`, sent `fields` (a form, by POST, in
  // the view's own session): the edit page as a submitted form shows it.
  // Only to this computer's wiki; the text never goes in the address.
  // Resolves when the page has loaded; rejects when it could not.
  openEditForm(title, fields) {
    if (!this.view) {
      return Promise.reject(new Error('הוויקי אינו מוצג'));
    }
    const url = `${this.homeUrl()}index.php?${new URLSearchParams({ title, action: 'submit' })}`;
    if (!isWikiUrl(url, this.port)) {
      return Promise.reject(new Error('כתובת שאינה של הוויקי המקומי'));
    }
    const body = new URLSearchParams(fields).toString();
    const contents = this.view.webContents;
    return Promise.resolve(contents.loadURL(url, {
      postData: [{ type: 'rawData', bytes: Buffer.from(body, 'utf8') }],
      extraHeaders: 'Content-Type: application/x-www-form-urlencoded'
    })).then(() => this.dropBlankEntry(contents));
  }

  // An empty page in place of the wiki's page (see main.js,
  // resolveFromScreen): no page of the wiki, nor its scripts, is alive in the
  // view when the app's form is posted. The page shown may ask before it is
  // left (askToLeave); staying rejects (ERR_ABORTED).
  blank() {
    if (!this.view) {
      return Promise.reject(new Error('הוויקי אינו מוצג'));
    }
    return Promise.resolve(this.view.webContents.loadURL('about:blank'));
  }

  // The empty page of blank(), just before the page now shown, taken out of
  // the history: "back" goes to the page before it
  dropBlankEntry(contents) {
    const history = contents.isDestroyed() ? null : contents.navigationHistory;
    if (!history || typeof history.removeEntryAtIndex !== 'function') {
      return;
    }
    const index = history.getActiveIndex() - 1;
    const entry = index >= 0 ? history.getEntryAtIndex(index) : null;
    if (entry && entry.url === 'about:blank') {
      history.removeEntryAtIndex(index);
    }
  }

  // What the app's edit form needs from the local wiki, as its API gives it to
  // the view's own session (its cookies): { token, hooks }. token: the edit
  // token of whoever uses the wiki in the view (logged in or not), or null.
  // hooks: whether the hooks of a resolution are loaded (`flag` in siteinfo,
  // at `version`). The token never goes through the page, never in an
  // address that is shown or kept, and is never logged: the errors do not
  // say what came back.
  async resolveState(flag, version) {
    if (!this.view) {
      throw new Error('הוויקי אינו מוצג');
    }
    const url = `${this.homeUrl()}api.php?${new URLSearchParams({ action: 'query', meta: 'tokens|siteinfo', siprop: 'general', type: 'csrf', format: 'json', formatversion: '2' })}`;
    const response = await this.view.webContents.session.fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    let answer;
    try {
      answer = await response.json();
    } catch (error) {
      throw new Error('the answer is not JSON');
    }
    const query = (answer && answer.query) || {};
    const token = query.tokens && query.tokens.csrftoken;
    const hooks = Boolean(query.general) && query.general[flag] === version;
    // MediaWiki's tokens end with "+\\"
    return { token: typeof token === 'string' && token.endsWith('+\\') && token.length <= 200 ? token : null, hooks };
  }

  // Load `url`, a page of the local wiki, in place of the page a submitted
  // form is leaving (see main.js, wikiRedirected): without asking
  load(url) {
    if (this.view && isWikiUrl(url, this.port)) {
      this.leaving = true;
      // A load replaced by another one rejects; nothing waits for it
      Promise.resolve(this.view.webContents.loadURL(url)).catch(() => {}).finally(() => {
        this.leaving = false;
      });
    }
  }

  // Navigation for the menu and the bar
  goHome() {
    if (this.view) {
      this.view.webContents.loadURL(this.homeUrl());
    }
  }

  goBack() {
    if (this.view && this.view.webContents.navigationHistory.canGoBack()) {
      this.view.webContents.navigationHistory.goBack();
    }
  }

  goForward() {
    if (this.view && this.view.webContents.navigationHistory.canGoForward()) {
      this.view.webContents.navigationHistory.goForward();
    }
  }

  reload() {
    if (this.view) {
      this.view.webContents.reload();
    }
  }

  // Open the page that is shown in the system browser
  openInBrowser() {
    if (!this.view) {
      return;
    }
    const url = this.view.webContents.getURL();
    openExternally(isWikiUrl(url, this.port) ? url : this.homeUrl());
  }

  focus() {
    if (this.view) {
      this.view.webContents.focus();
    }
  }

  // What the bar shows: the page title and whether back/forward are possible
  describe() {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return { shown: false, title: null, canGoBack: false, canGoForward: false };
    }
    const contents = this.view.webContents;
    return {
      shown: true,
      title: contents.getTitle(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward()
    };
  }
}

module.exports = { WikiView, WIKI_BAR_HEIGHT, WIKI_PARTITION, isWikiUrl, openExternally, errorPage, refuseServiceWorkers };
