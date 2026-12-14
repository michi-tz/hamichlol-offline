// A page of the app laid over the main window in a view of its own: over the
// wiki too, which is a view of its own above the app page, so whatever lies
// over it has to be a view above it in turn. It does not move anything aside,
// and closing it leaves what it lay over as it was. The panel of alerts and
// messages (notifications-panel.js) and the screen of the local edits waiting
// to be uploaded are such views.
//
// The window is laid out right to left when Chromium's interface language is
// (the app runs it in Hebrew), and then a view's x counts from the window's
// right edge: `bounds` is told whether it is (`mirrored`).

const path = require('path');
const { WebContentsView } = require('electron');

const BACKGROUND = '#ffffff';

// Whether text in the language of `locale` (e.g. "he", "ar-EG") is written
// right to left
function isRightToLeft(locale) {
  return /^(ar|fa|he|iw|ps|sd|ug|ur|yi|dv|ckb)(\b|[-_])/i.test(String(locale || ''));
}

// The whole content area of `width` x `height` below `top` (the bar above the
// wiki, when it is shown), the same either way the window is laid out
function belowBarBounds({ width, height, top }) {
  return { x: 0, y: top, width, height: Math.max(0, height - top) };
}

class OverlayView {
  // `page`: the file of renderer/ it shows; `bounds({ width, height, top,
  // mirrored })`: where it goes in the window's content area; `mirrored()`:
  // whether the window is laid out right to left; `top()`: how much of the
  // window's top it leaves free (the wiki bar); `webPreferences`: over the
  // default (Node.js in the page, as the app's own page has it)
  constructor({ page, bounds = belowBarBounds, mirrored = () => false, top = () => 0, webPreferences = {} }) {
    this.page = page;
    this.bounds = bounds;
    this.mirrored = mirrored;
    this.top = top;
    this.webPreferences = webPreferences;
    this.window = null;
    this.view = null;
    this.layout = this.layout.bind(this);
  }

  isShown() {
    return this.view !== null;
  }

  get webContents() {
    return this.view ? this.view.webContents : null;
  }

  // Lay the view over `window` (above every view it has), or bring it to the
  // top again if it is there already
  show(window) {
    if (this.view && this.window === window) {
      // Added again (which moves it to the top) only when a view added later
      // (the wiki) covers it: re-adding takes the keyboard focus away
      const children = window.contentView.children;
      if (children[children.length - 1] !== this.view) {
        window.contentView.addChildView(this.view);
      }
      this.layout();
      return;
    }
    this.hide();
    const view = new WebContentsView({ webPreferences: { nodeIntegration: true, contextIsolation: false, ...this.webPreferences } });
    this.view = view;
    this.window = window;
    const contents = view.webContents;
    // Nothing opens from it, in it or in a window of its own: a new window is
    // denied, and a navigation away from its page is stopped. (What it sends
    // to the system browser, it asks the main process for.)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    view.setBackgroundColor(BACKGROUND);
    window.contentView.addChildView(view);
    this.layout();
    window.on('resize', this.layout);
    window.on('enter-full-screen', this.layout);
    window.on('leave-full-screen', this.layout);
    contents.loadFile(path.join(__dirname, 'renderer', this.page));
  }

  hide() {
    const { view, window } = this;
    if (!view) {
      return;
    }
    this.view = null;
    this.window = null;
    if (window && !window.isDestroyed()) {
      window.removeListener('resize', this.layout);
      window.removeListener('enter-full-screen', this.layout);
      window.removeListener('leave-full-screen', this.layout);
      window.contentView.removeChildView(view);
    }
    if (!view.webContents.isDestroyed()) {
      view.webContents.close();
    }
  }

  layout() {
    if (!this.view || !this.window || this.window.isDestroyed()) {
      return;
    }
    const [width, height] = this.window.getContentSize();
    this.view.setBounds(this.bounds({ width, height, top: this.top(), mirrored: this.mirrored() }));
  }

  focus() {
    if (this.view) {
      this.view.webContents.focus();
    }
  }
}

module.exports = { OverlayView, belowBarBounds, isRightToLeft };
