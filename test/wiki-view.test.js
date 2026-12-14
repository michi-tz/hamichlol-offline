// Where the views are placed in the window: the wiki (src/wiki-view.js) and
// the panel of alerts and messages laid over it (src/notifications-panel.js).

const { describe, it } = require('mocha');
const { expect } = require('chai');

const { WikiView, WIKI_BAR_HEIGHT, refuseServiceWorkers } = require('../src/wiki-view');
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

describe('The wiki\'s session', function() {
  // A session's onBeforeSendHeaders, as Electron calls it: the listener, and
  // what it answers for a request with `requestHeaders`
  const listen = () => {
    const set = [];
    refuseServiceWorkers({ webRequest: { onBeforeSendHeaders: listener => set.push(listener) } });
    expect(set).to.have.lengthOf(1);
    return requestHeaders => {
      let answer = null;
      set[0]({ url: 'http://127.0.0.1:8080/index.php', requestHeaders }, value => { answer = value; });
      return answer;
    };
  };

  it('should refuse the request of a service worker\'s script, so that none can be registered', function() {
    const answer = listen();
    expect(answer({ 'Service-Worker': 'script', Accept: '*/*' })).to.deep.equal({ cancel: true });
    expect(answer({ 'service-worker': 'script' })).to.deep.equal({ cancel: true });
  });

  it('should let every other request go as it is', function() {
    const answer = listen();
    // Its headers untouched: the cookies of the session, a form's type
    expect(answer({ Cookie: 'session=1', 'Content-Type': 'application/x-www-form-urlencoded' })).to.deep.equal({ cancel: false });
    expect(answer({ 'Service-Worker-Navigation-Preload': 'true' })).to.deep.equal({ cancel: false });
    expect(answer(undefined)).to.deep.equal({ cancel: false });
  });
});
