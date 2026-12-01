// Where the wiki view is placed in the window (src/wiki-view.js, layout()).

const { describe, it } = require('mocha');
const { expect } = require('chai');

const { WikiView, WIKI_BAR_HEIGHT, SIDE_PANEL_WIDTH } = require('../src/wiki-view');

// A wiki view in a window of 1200 x 800, without Electron
function placed({ mirrored, reserved }) {
  const view = new WikiView({ mirrored });
  let bounds = null;
  view.view = { setBounds: value => { bounds = value; } };
  view.window = { isDestroyed: () => false, getContentSize: () => [1200, 800] };
  view.setReservedWidth(reserved);
  return bounds;
}

describe('Wiki view layout', function() {
  it('should fill the window below the bar', function() {
    for (const mirrored of [false, true]) {
      expect(placed({ mirrored, reserved: 0 })).to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width: 1200, height: 800 - WIKI_BAR_HEIGHT });
    }
  });

  it('should leave the left of the window to the side panel', function() {
    expect(placed({ mirrored: false, reserved: SIDE_PANEL_WIDTH })).to.deep.equal({ x: SIDE_PANEL_WIDTH, y: WIKI_BAR_HEIGHT, width: 1200 - SIDE_PANEL_WIDTH, height: 800 - WIKI_BAR_HEIGHT });
  });

  it('should count from the right in a window laid out right to left (Windows in Hebrew)', function() {
    // x = 0 from the right: the view takes the right part, the left stays free
    expect(placed({ mirrored: true, reserved: SIDE_PANEL_WIDTH })).to.deep.equal({ x: 0, y: WIKI_BAR_HEIGHT, width: 1200 - SIDE_PANEL_WIDTH, height: 800 - WIKI_BAR_HEIGHT });
  });

  it('should take mirroring as the system does by default', function() {
    expect(new WikiView().mirrored).to.equal(process.platform === 'win32');
  });
});
