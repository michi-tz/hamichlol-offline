// Where the views are placed in the window: the wiki (src/wiki-view.js) and
// the panel of alerts and messages laid over it (src/notifications-panel.js).

const { describe, it } = require('mocha');
const { expect } = require('chai');

const { WikiView, WIKI_BAR_HEIGHT } = require('../src/wiki-view');
const { PANEL_WIDTH, panelBounds, isRightToLeft } = require('../src/notifications-panel');

describe('View layout', function() {
  it('should fill the window below the bar with the wiki', function() {
    const view = new WikiView();
    let bounds = null;
    view.view = { setBounds: value => { bounds = value; } };
    view.window = { isDestroyed: () => false, getContentSize: () => [1200, 800] };
    view.layout();
    expect(bounds).to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width: 1200, height: 800 - WIKI_BAR_HEIGHT });
  });

  it('should lay the panel over the left of the window, below the bar when the wiki is shown', function() {
    expect(panelBounds({ width: 1200, height: 800, top: WIKI_BAR_HEIGHT, mirrored: false }))
      .to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width: PANEL_WIDTH, height: 800 - WIKI_BAR_HEIGHT });
    expect(panelBounds({ width: 1200, height: 800, top: 0, mirrored: false }))
      .to.deep.equal({ x: 0, y: 0, width: PANEL_WIDTH, height: 800 });
  });

  it('should count from the right in a window laid out right to left (an interface in Hebrew)', function() {
    // x from the right edge: the panel still ends up at the left
    expect(panelBounds({ width: 1200, height: 800, top: WIKI_BAR_HEIGHT, mirrored: true }))
      .to.deep.equal({ x: 1200 - PANEL_WIDTH, y: WIKI_BAR_HEIGHT, width: PANEL_WIDTH, height: 800 - WIKI_BAR_HEIGHT });
  });

  it('should know which languages are written right to left', function() {
    for (const locale of ['he', 'he-IL', 'ar', 'ar-EG', 'fa', 'yi', 'iw']) {
      expect(isRightToLeft(locale), locale).to.be.true;
    }
    for (const locale of ['en-US', 'ru', 'hr', 'fr', '', undefined]) {
      expect(isRightToLeft(locale), String(locale)).to.be.false;
    }
  });
});
