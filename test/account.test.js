// The account on the site (src/sync/account.js) and the requests to it
// (src/sync/remote-api.js), against the fake site of test/fixtures/fake-site.js.
// The "browser" is a fetch of the authorization page that follows its
// redirect back to the app, as a user who approves the access would.

const { describe, it, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');

const { makeTempDir, removeDir, setEnv, waitFor } = require('./helpers');
const { startFakeSite } = require('./fixtures/fake-site');
const account = require('../src/sync/account');
const remote = require('../src/sync/remote-api');

// Electron's safeStorage, with an encryption that is easy to spot
function fakeSafeStorage({ available = true } = {}) {
  return {
    available,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString: text => Buffer.from(`enc:${Buffer.from(text).toString('hex')}`),
    decryptString: buffer => Buffer.from(buffer.toString().replace(/^enc:/, ''), 'hex').toString()
  };
}

describe('Sync: the account on the site', function() {
  this.timeout(10000);

  let site;
  let tempDir;
  let restoreEnv;
  let opened;
  let browser;
  let safeStorage;

  // What the user's browser does with the authorization page: by default,
  // approve and come back to the app
  const approve = async url => {
    await fetch(url, { redirect: 'follow' });
  };

  function configure(options = {}) {
    account.configure({
      dataPath: () => tempDir,
      safeStorage,
      openExternal: async url => {
        opened.push(url);
        // Not awaited by the app; the callback settles the login
        browser(url).catch(() => {});
      },
      canReachSite: () => true,
      ...options
    });
  }

  beforeEach(async function() {
    site = await startFakeSite();
    tempDir = makeTempDir('account');
    restoreEnv = setEnv({ HAMICHLOL_SITE_URL: site.url, HAMICHLOL_OAUTH_CLIENT_ID: site.clientId });
    opened = [];
    browser = approve;
    safeStorage = fakeSafeStorage();
    remote.setFetch((...args) => fetch(...args));
    configure();
  });

  afterEach(async function() {
    account.cancelLogin();
    await site.close();
    restoreEnv();
    removeDir(tempDir);
  });

  it('should not offer to log in before the app is registered on the site, or where it may not reach it', async function() {
    restoreEnv();
    // An empty override: as before the app was registered on the site
    restoreEnv = setEnv({ HAMICHLOL_SITE_URL: site.url, HAMICHLOL_OAUTH_CLIENT_ID: '' });
    expect(account.getStatus()).to.include({ configured: false, available: false, loggedIn: false });
    expect((await account.login().catch(e => e)).message).to.include('עדיין לא נרשם');

    process.env.HAMICHLOL_OAUTH_CLIENT_ID = site.clientId;
    configure({ canReachSite: () => false });
    expect(account.getStatus()).to.include({ configured: true, available: false });
    expect((await account.login().catch(e => e)).message).to.include('במצב פיתוח');
    expect(site.requests).to.deep.equal([]);
  });

  it('should log in through the browser with PKCE, and keep the tokens encrypted', async function() {
    const result = await account.login();

    expect(result).to.deep.equal({ username: 'מוטי בוט' });
    expect(account.getStatus()).to.include({ loggedIn: true, username: 'מוטי בוט', loggingIn: false, persistent: true, problem: null });

    const authorize = new URL(opened[0]);
    expect(authorize.origin + authorize.pathname).to.equal(`${site.url}/w/rest.php/oauth2/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).to.include({ response_type: 'code', client_id: site.clientId, code_challenge_method: 'S256' });
    const redirect = new URL(authorize.searchParams.get('redirect_uri'));
    expect(redirect.hostname).to.equal('127.0.0.1');
    expect(redirect.pathname).to.equal('/oauth/callback');

    const exchange = site.requests.find(request => request.params.grant_type === 'authorization_code');
    expect(exchange.params.code_verifier).to.match(/^[A-Za-z0-9_-]{43,128}$/);
    expect(exchange.params.client_id).to.equal(site.clientId);
    expect(exchange.params).to.not.have.property('client_secret');

    // Encrypted on disk: no token in the clear
    const stored = fs.readFileSync(path.join(tempDir, 'account.json'), 'utf8');
    expect(JSON.parse(stored).username).to.equal('מוטי בוט');
    for (const token of [...site.accessTokens, ...site.refreshTokens]) {
      expect(stored).to.not.include(token);
    }
    // The app stopped listening for the browser
    const error = await fetch(redirect.href).catch(e => e);
    expect(error).to.be.an('error');
  });

  it('should still be logged in after a restart, where the tokens could be kept', async function() {
    await account.login();
    configure();
    expect(account.getStatus()).to.include({ loggedIn: true, username: 'מוטי בוט' });
    expect(site.accessTokens.has(await account.accessToken())).to.be.true;
  });

  it('should keep the login in memory only when the system cannot encrypt it', async function() {
    safeStorage = fakeSafeStorage({ available: false });
    configure();
    await account.login();
    expect(account.getStatus()).to.include({ loggedIn: true, persistent: false });
    expect(fs.existsSync(path.join(tempDir, 'account.json'))).to.be.false;
    configure();
    expect(account.getStatus().loggedIn).to.be.false;
  });

  it('should report access the user did not approve', async function() {
    site.deny = true;
    const error = await account.login().catch(e => e);
    expect(error.message).to.include('לא אושרה');
    expect(account.getStatus()).to.include({ loggedIn: false, loggingIn: false });
  });

  it('should ignore a return to the app that does not belong to the login', async function() {
    browser = async url => {
      const redirect = new URL(new URL(url).searchParams.get('redirect_uri'));
      const stray = await fetch(`${redirect.href}?code=forged&state=wrong`);
      expect(await stray.text()).to.include('אינו שייך להתחברות הנוכחית');
      expect((await fetch(`${redirect.origin}/other`)).status).to.equal(404);
      await approve(url);
    };
    expect(await account.login()).to.deep.equal({ username: 'מוטי בוט' });
    expect(site.requests.filter(request => request.params.code === 'forged')).to.deep.equal([]);
  });

  it('should let a login that waits for the browser be cancelled', async function() {
    browser = async () => {};
    const login = account.login().catch(e => e);
    expect(await waitFor(() => account.getStatus().loggingIn)).to.be.true;
    expect((await account.login().catch(e => e)).message).to.include('כבר בתהליך');
    account.cancelLogin();
    const error = await login;
    expect(error.cancelled).to.be.true;
    expect(account.getStatus()).to.include({ loggedIn: false, loggingIn: false });
  });

  it('should renew an access token about to expire, once for callers at the same time, and keep the new tokens', async function() {
    site.expiresIn = 30;
    await account.login();
    const before = fs.readFileSync(path.join(tempDir, 'account.json'), 'utf8');

    const tokens = await Promise.all([account.accessToken(), account.accessToken(), account.accessToken()]);

    expect(site.refreshCount).to.equal(1);
    expect(new Set(tokens).size).to.equal(1);
    expect(fs.readFileSync(path.join(tempDir, 'account.json'), 'utf8')).to.not.equal(before);
    // The renewed tokens are the ones kept across a restart
    configure();
    site.expiresIn = 3600;
    await account.accessToken();
    expect(site.refreshCount).to.equal(2);
    expect(account.getStatus().loggedIn).to.be.true;
  });

  it('should log out when the site refuses the account, and say why', async function() {
    await account.login();
    site.revoked = true;

    const error = await account.apiGet({ action: 'query', meta: 'notifications' }).catch(e => e);

    expect(error).to.be.instanceOf(remote.AuthError);
    expect(account.getStatus()).to.include({ loggedIn: false });
    expect(account.getStatus().problem).to.include('פגה או בוטלה');
    expect(fs.existsSync(path.join(tempDir, 'account.json'))).to.be.false;
  });

  it('should stay logged in when the site is blocked or cannot be reached', async function() {
    site.expiresIn = 30;
    await account.login();

    site.blocked = true;
    const blocked = await account.apiGet({ action: 'query', meta: 'notifications' }).catch(e => e);
    expect(blocked).to.be.instanceOf(remote.SiteUnreachableError);
    expect(blocked.message).to.include('מחוץ לישראל');
    expect(account.getStatus().loggedIn).to.be.true;

    await site.close();
    const offline = await account.apiGet({ action: 'query', meta: 'notifications' }).catch(e => e);
    expect(offline).to.be.instanceOf(remote.SiteUnreachableError);
    expect(account.getStatus().loggedIn).to.be.true;
  });

  it('should stay logged in when renewing fails for a reason other than a refusal', async function() {
    site.expiresIn = 30;
    await account.login();
    for (const status of [404, 500, 429]) {
      site.tokenEndpointStatus = status;
      const error = await account.accessToken().catch(e => e);
      expect(error, String(status)).to.be.instanceOf(remote.SiteUnreachableError);
      expect(account.getStatus().loggedIn, String(status)).to.be.true;
    }
    site.tokenEndpointStatus = null;
    expect(site.accessTokens.has(await account.accessToken())).to.be.true;
  });

  it('should not use a login kept for another site', async function() {
    await account.login();
    process.env.HAMICHLOL_SITE_URL = 'http://127.0.0.1:1';
    configure();
    expect(account.getStatus().loggedIn).to.be.false;
    process.env.HAMICHLOL_SITE_URL = site.url;
    configure();
    expect(account.getStatus().loggedIn).to.be.true;
  });

  it('should keep no account when the login is cancelled after the browser came back', async function() {
    site.delayMs = 300;
    const login = account.login().catch(e => e);
    // The browser has come back; the code is being exchanged
    expect(await waitFor(() => site.requests.some(request => request.path.endsWith('/oauth2/authorize')))).to.be.true;
    await new Promise(resolve => setTimeout(resolve, 100));
    account.cancelLogin();
    const error = await login;
    expect(error.cancelled).to.be.true;
    expect(account.getStatus().loggedIn).to.be.false;
    expect(fs.existsSync(path.join(tempDir, 'account.json'))).to.be.false;
  });

  it('should not use a kept login where the app may not reach the site (dev mode)', async function() {
    await account.login();
    configure({ canReachSite: () => false });
    expect(account.getStatus()).to.include({ loggedIn: false });
    expect(await account.accessToken().catch(e => e)).to.be.instanceOf(remote.AuthError);
    configure();
    expect(account.getStatus().loggedIn).to.be.true;
  });

  it('should send no personal details to the site', async function() {
    remote.setUserAgent('HamichlolOffline/9.9 (desktop app)');
    await account.login();
    // The authorization page is the browser's request, not the app's
    const fromApp = site.requests.filter(request => !request.path.endsWith('/oauth2/authorize'));
    expect(fromApp).to.not.be.empty;
    for (const request of fromApp) {
      expect(request.userAgent).to.equal('HamichlolOffline/9.9 (desktop app)');
    }
  });

  it('should forget the tokens on logout', async function() {
    await account.login();
    account.logout();
    expect(account.getStatus()).to.include({ loggedIn: false, problem: null });
    expect(fs.existsSync(path.join(tempDir, 'account.json'))).to.be.false;
    expect((await account.accessToken().catch(e => e))).to.be.instanceOf(remote.AuthError);
  });
});
