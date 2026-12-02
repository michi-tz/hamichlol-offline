// The notifications of the account (src/sync/notifications.js), against the
// fake site of test/fixtures/fake-site.js.

const { describe, it, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');

const { makeTempDir, removeDir, setEnv, waitFor } = require('./helpers');
const { startFakeSite } = require('./fixtures/fake-site');
const account = require('../src/sync/account');
const notifications = require('../src/sync/notifications');
const remote = require('../src/sync/remote-api');

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(text),
  decryptString: buffer => buffer.toString()
};

// A notification as Echo's API gives it with notformat=model
function notification(id, { header = `<strong>עורך</strong> הזכיר אותך בדף &quot;שיחה&quot;`, url, read = false, minutesAgo = id, section = 'alert' } = {}) {
  const time = new Date(Date.UTC(2026, 11, 1, 12, 0) - minutesAgo * 60000);
  return {
    wiki: 'hamichlol_main-mw_',
    id,
    type: 'mention',
    category: 'mention',
    section,
    timestamp: { utciso8601: time.toISOString().replace(/\.\d+Z$/, 'Z'), utcunix: String(time / 1000) },
    title: { full: 'שיחה:ירושלים', namespace: 'שיחה', 'namespace-key': 1, text: 'ירושלים' },
    agent: { id: 5, name: 'עורך' },
    ...(read ? { read: '20261201120000' } : {}),
    '*': {
      header,
      compactHeader: header,
      body: 'תוכן <b>ההודעה</b>',
      iconUrl: '/w/extensions/Echo/modules/icons/mention.svg',
      links: { primary: { url: url || `https://www.hamichlol.org.il/w/index.php?title=%D7%A9%D7%99%D7%97%D7%94:${id}`, label: '' }, secondary: [] }
    }
  };
}

describe('Sync: notifications from the site', function() {
  this.timeout(10000);

  let site;
  let tempDir;
  let restoreEnv;
  let announced;

  async function login() {
    account.configure({
      dataPath: () => tempDir,
      safeStorage,
      openExternal: async url => {
        fetch(url, { redirect: 'follow' }).catch(() => {});
      },
      canReachSite: () => true
    });
    await account.login();
  }

  beforeEach(async function() {
    site = await startFakeSite();
    tempDir = makeTempDir('notifications');
    restoreEnv = setEnv({ HAMICHLOL_SITE_URL: site.url, HAMICHLOL_OAUTH_CLIENT_ID: site.clientId });
    remote.setFetch((...args) => fetch(...args));
    announced = [];
    notifications.configure({ dataPath: () => tempDir, notify: message => announced.push(message) });
    await login();
  });

  afterEach(async function() {
    notifications.stop();
    await site.close();
    restoreEnv();
    removeDir(tempDir);
  });

  it('should fetch the notifications as the user, and show their text only', async function() {
    site.notifications = [notification(1), notification(2, { read: true })];

    await notifications.checkNow();

    const request = site.requests.find(entry => entry.params.meta === 'notifications');
    expect(request.auth).to.be.a('string');
    expect(request.params).to.include({ notformat: 'model', notprop: 'list|count', format: 'json', notgroupbysection: '1', notsections: 'alert|message', notalertunreadfirst: '1', notmessageunreadfirst: '1', notlimit: '25' });
    const status = notifications.getStatus();
    expect(status).to.include({ loggedIn: true, unread: 1, problem: null, checking: false });
    expect(status.items).to.have.lengthOf(2);
    expect(status.items[0]).to.include({
      id: '1',
      section: 'alert',
      header: 'עורך הזכיר אותך בדף "שיחה"',
      body: 'תוכן ההודעה',
      read: false,
      agent: 'עורך',
      timestamp: '2026-12-01T11:59:00Z'
    });
    expect(status.items[1]).to.include({ id: '2', read: true });
  });

  it('should open only pages of the site', async function() {
    site.notifications = [
      notification(1, { url: 'https://evil.example/phish' }),
      notification(2, { url: 'javascript:alert(1)' }),
      notification(3, { url: 'http://www.hamichlol.org.il/plain' }),
      notification(4)
    ];
    await notifications.checkNow();
    // The app is pointed at the fake site: its pages count as the site's
    const urls = Object.fromEntries(notifications.getStatus().items.map(item => [item.id, item.url]));
    const fallback = `${site.url}/w/index.php?title=Special%3ANotifications`;
    expect(urls['1']).to.equal(fallback);
    expect(urls['2']).to.equal(fallback);
    expect(urls['3']).to.equal(fallback);

    restoreEnv();
    restoreEnv = setEnv({ HAMICHLOL_SITE_URL: undefined, HAMICHLOL_OAUTH_CLIENT_ID: site.clientId });
    const { toItem } = notifications._internal;
    expect(toItem(notification(4), new Set()).url).to.match(/^https:\/\/www\.hamichlol\.org\.il\//);
    expect(toItem(notification(5, { url: 'http://www.hamichlol.org.il/x' }), new Set()).url).to.equal('https://www.hamichlol.org.il/w/index.php?title=Special%3ANotifications');
  });

  it('should announce new unread ones: a summary at first, then what is new, by kind', async function() {
    site.notifications = [notification(1), notification(2), notification(3, { read: true }), notification(8, { section: 'message' })];
    await notifications.checkNow();
    expect(announced).to.deep.equal([{ title: 'אתר המכלול', body: 'יש לך 2 התראות והודעה אחת שלא נקראו' }]);

    await notifications.checkNow();
    expect(announced).to.have.lengthOf(1);

    site.notifications.unshift(notification(4, { header: 'תודה <b>ממשתמש</b>', minutesAgo: 0 }));
    await notifications.checkNow();
    expect(announced[1]).to.deep.equal({ title: 'התראה חדשה באתר המכלול', body: 'תודה ממשתמש' });

    site.notifications.unshift(notification(9, { header: 'הודעה בדף השיחה', minutesAgo: 0, section: 'message' }));
    await notifications.checkNow();
    expect(announced[2]).to.deep.equal({ title: 'הודעה חדשה באתר המכלול', body: 'הודעה בדף השיחה' });

    site.notifications.unshift(notification(5, { minutesAgo: 0 }), notification(6, { minutesAgo: 0 }), notification(7, { minutesAgo: 0, section: 'message' }));
    await notifications.checkNow();
    expect(announced[3]).to.deep.equal({ title: 'אתר המכלול', body: 'חדש באתר: 2 התראות והודעה אחת' });
  });

  it('should keep alerts and messages apart, each with its own count, and fetch each kind on its own', async function() {
    // More alerts than one request brings: the messages are still there
    site.notifications = [
      ...Array.from({ length: 30 }, (unused, index) => notification(100 + index)),
      notification(1, { section: 'message', minutesAgo: 500 }),
      notification(2, { section: 'message', minutesAgo: 600, read: true })
    ];
    await notifications.checkNow();
    const status = notifications.getStatus();
    expect(status.items.filter(item => item.section === 'alert')).to.have.lengthOf(30);
    expect(status.items.filter(item => item.section === 'message').map(item => item.id)).to.deep.equal(['1', '2']);
    expect(status.unreadBySection).to.deep.equal({ alert: 30, message: 1 });
    expect(status.unread).to.equal(31);

    notifications.markAllRead('message');
    expect(notifications.getStatus().unreadBySection).to.deep.equal({ alert: 30, message: 0 });
    notifications.markAllRead('alert');
    expect(notifications.getStatus().unread).to.equal(0);
  });

  it('should go on to the next page while it holds unread ones, and only then', async function() {
    // 60 unread alerts, then 40 read ones; 3 unread messages
    site.notifications = [
      ...Array.from({ length: 60 }, (unused, index) => notification(1000 + index)),
      ...Array.from({ length: 40 }, (unused, index) => notification(2000 + index, { read: true })),
      ...Array.from({ length: 3 }, (unused, index) => notification(3000 + index, { section: 'message' }))
    ];
    await notifications.checkNow();
    expect(notifications.getStatus().unreadBySection).to.deep.equal({ alert: 60, message: 3 });
    const requests = site.requests.filter(entry => entry.params.meta === 'notifications');
    // 25, 50, then 75 (ending with read ones): no fourth page; messages once
    expect(requests).to.have.lengthOf(3);
    expect(requests.map(entry => entry.params.notsections)).to.deep.equal(['alert|message', 'alert', 'alert']);
    expect(requests[1].params.notalertcontinue).to.equal('25');
  });

  it('should count each kind in Hebrew', function() {
    const { describeCounts } = notifications._internal;
    expect(describeCounts(3, 2)).to.equal('3 התראות ו-2 הודעות');
    expect(describeCounts(1, 1)).to.equal('התראה אחת והודעה אחת');
    expect(describeCounts(0, 4)).to.equal('4 הודעות');
    expect(describeCounts(2, 0)).to.equal('2 התראות');
  });

  it('should keep notifications marked read on this computer, across restarts', async function() {
    site.notifications = [notification(1), notification(2), notification(3)];
    await notifications.checkNow();
    notifications.markRead(['2']);
    expect(notifications.getStatus().unread).to.equal(2);

    notifications.configure({ dataPath: () => tempDir, notify: message => announced.push(message) });
    await notifications.checkNow();
    expect(notifications.getStatus().items.find(item => item.id === '2').read).to.be.true;
    notifications.markAllRead();
    expect(notifications.getStatus().unread).to.equal(0);
    // Nothing was written to the site
    expect(site.requests.filter(entry => entry.method === 'POST' && entry.path.endsWith('api.php'))).to.deep.equal([]);
  });

  it('should report a site it cannot reach, and try again sooner, without logging out', async function() {
    site.blocked = true;
    await notifications.checkNow();
    expect(notifications.getStatus().problem).to.include('מחוץ לישראל');
    expect(account.getStatus().loggedIn).to.be.true;

    site.blocked = false;
    site.notifications = [notification(1)];
    await notifications.checkNow();
    expect(notifications.getStatus()).to.include({ problem: null, unread: 1 });
  });

  it('should show nothing once the site logs the user out', async function() {
    site.notifications = [notification(1)];
    await notifications.checkNow();
    site.revoked = true;
    await notifications.checkNow();
    expect(account.getStatus().loggedIn).to.be.false;
    expect(notifications.getStatus()).to.include({ loggedIn: false, unread: 0, problem: null });
    expect(notifications.getStatus().items).to.deep.equal([]);
  });

  it('should say so when the site refuses the account although it is still logged in', async function() {
    site.notifications = [notification(1)];
    await notifications.checkNow();
    site.apiRefuses = true;
    await notifications.checkNow();
    expect(account.getStatus().loggedIn).to.be.true;
    expect(notifications.getStatus().problem).to.include('האתר לא קיבל את ההתחברות');
    // Renewed once, then given up on
    expect(site.refreshCount).to.equal(1);
  });

  it('should log out when a refused token cannot be renewed', async function() {
    account.logout();
    site.noRefreshToken = true;
    await login();
    site.revoked = true;
    await notifications.checkNow();
    expect(account.getStatus()).to.include({ loggedIn: false });
    expect(account.getStatus().problem).to.include('פגה או בוטלה');
  });

  it('should never show one user\'s notifications to the next', async function() {
    site.notifications = [notification(1)];
    await notifications.checkNow();
    expect(notifications.getStatus().unread).to.equal(1);
    account.logout();
    site.username = 'משתמש אחר';
    site.notifications = [];
    await login();
    // Before the new user's first check, as after it
    expect(notifications.getStatus()).to.include({ unread: 0, lastCheck: null });
    expect(notifications.getStatus().items).to.deep.equal([]);
    await notifications.checkNow();
    expect(notifications.getStatus().items).to.deep.equal([]);
  });

  it('should check at once when started, then on schedule, never two checks at the same time', async function() {
    notifications.configure({ dataPath: () => tempDir, notify: () => {}, intervalMs: 100 });
    const checks = () => site.requests.filter(entry => entry.params.meta === 'notifications').length;
    const [a, b] = [notifications.checkNow(), notifications.checkNow()];
    expect(a).to.equal(b);
    await a;
    expect(checks()).to.equal(1);

    notifications.start();
    expect(await waitFor(() => checks() >= 4, 3000)).to.be.true;
    notifications.stop();
    await waitFor(() => !notifications.getStatus().checking);
    const after = checks();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(checks()).to.equal(after);
  });

  it('should show and announce nothing of an answer that came after the user logged out', async function() {
    site.notifications = [notification(1)];
    site.delayMs = 300;
    const checking = notifications.checkNow();
    await new Promise(resolve => setTimeout(resolve, 100));
    account.logout();
    await checking;
    expect(announced).to.deep.equal([]);
    expect(notifications.getStatus().items).to.deep.equal([]);
  });

  it('should keep what was read and seen apart for each user', async function() {
    site.notifications = [notification(1)];
    await notifications.checkNow();
    notifications.markRead(['1']);
    const stored = JSON.parse(fs.readFileSync(path.join(tempDir, 'notifications.json'), 'utf8'));
    expect(stored['מוטי בוט']).to.deep.equal({ read: ['1'], seen: ['1'] });
  });
});
