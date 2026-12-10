// The panel of alerts and messages from the site (renderer/panel.html), laid
// over the main window at its left (see overlay-view.js): over the wiki too.
// It does not move anything aside.
//
// The window is laid out right to left when Chromium's interface language is
// (the app runs it in Hebrew), and then a view's x counts from the window's
// right edge: the panel is placed by that.

const { OverlayView, isRightToLeft } = require('./overlay-view');

const PANEL_WIDTH = 380;

// Where the panel goes in a content area of `width` x `height`, below `top`
// (the bar above the wiki, when it is shown): at the left, also when the
// layout is `mirrored`
function panelBounds({ width, height, top, mirrored }) {
  const panelWidth = Math.min(PANEL_WIDTH, width);
  return { x: mirrored ? width - panelWidth : 0, y: top, width: panelWidth, height: Math.max(0, height - top) };
}

class NotificationsPanel extends OverlayView {
  // `mirrored()`: whether the window is laid out right to left; `top()`: how
  // much of the window's top the panel leaves free (the wiki bar)
  constructor({ mirrored = () => false, top = () => 0, webPreferences = {} } = {}) {
    super({ page: 'panel.html', bounds: panelBounds, mirrored, top, webPreferences });
  }
}

module.exports = { NotificationsPanel, PANEL_WIDTH, panelBounds, isRightToLeft };
