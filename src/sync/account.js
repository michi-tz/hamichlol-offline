// The user's account on the site: logging in with OAuth 2.0, and keeping and
// renewing its tokens. See docs/sync-sketch.md, "התחברות".
//
// Login happens in the user's own browser: the app opens the site's
// authorization page there, with PKCE (S256) and a random `state`, and
// listens on 127.0.0.1 (a free port, for this login only) for the browser to
// come back with the code, which it exchanges for an access token and a
// refresh token. The app never sees the password.
//
// The tokens are kept encrypted with the system's key store (Electron's
// safeStorage). Where it is not available they are kept in memory only, and
// the user logs in again at the next start.
//
// The site renews the refresh token whenever it is used (and revokes the old
// one), so renewal runs one at a time and the new tokens are stored before
// they are used. Only the site refusing the token logs the user out; no
// connection, a timeout or Cloudflare's challenge leave the account as it is.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { EventEmitter } = require('events');
const site = require('./site');
const remote = require('./remote-api');

const ACCOUNT_FILE = 'account.json';
const CALLBACK_PATH = '/oauth/callback';
// How long the app waits for the browser to come back
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
// The access token is renewed this long before it expires
const RENEW_BEFORE_MS = 60 * 1000;

// Emits 'change' when the user logs in or out, or a login starts or ends
const events = new EventEmitter();

let config = {
  dataPath: () => null,
  // Electron's safeStorage, or null where it does not exist (tests)
  safeStorage: null,
  openExternal: async () => {},
  // Whether the app may reach the site at all (not in dev mode, unless it is
  // pointed at a test site)
  canReachSite: () => true
};

// { username, accessToken, refreshToken, expiresAt } or null
let session = null;
let loaded = false;
// The login in progress: { server, cancel } or null
let pendingLogin = null;
// Why the user was logged out by the site, until the next login
let loggedOutReason = null;
// The renewal in progress (a promise), so a refresh token is used once
let renewing = null;

function configure(options) {
  config = { ...config, ...options };
  session = null;
  loaded = false;
  loggedOutReason = null;
}

function accountFile() {
  const dir = config.dataPath();
  return dir ? path.join(dir, ACCOUNT_FILE) : null;
}

function canEncrypt() {
  try {
    return Boolean(config.safeStorage && config.safeStorage.isEncryptionAvailable());
  } catch (error) {
    return false;
  }
}

function load() {
  if (loaded) {
    return;
  }
  // Where the app may not reach the site (dev mode), a login kept on disk is
  // not used: its token would be sent to the site
  if (!config.canReachSite()) {
    return;
  }
  loaded = true;
  const file = accountFile();
  if (!file || !canEncrypt()) {
    return;
  }
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    // A login to another site (a test site) is never sent to this one
    if (stored.site !== site.siteUrl()) {
      return;
    }
    const secret = JSON.parse(config.safeStorage.decryptString(Buffer.from(stored.tokens, 'base64')));
    session = { username: stored.username, ...secret };
  } catch (error) {
    if (error.code !== 'ENOENT') {
      // Not the content: it may hold the tokens
      console.error('The saved login could not be read; logging in again is needed');
    }
  }
}

// Store the session (or remove it, for null). Written aside and renamed.
function save(value) {
  const file = accountFile();
  if (!file) {
    return;
  }
  if (!value || !canEncrypt()) {
    fs.rmSync(file, { force: true });
    return;
  }
  const { username, ...secret } = value;
  const tokens = config.safeStorage.encryptString(JSON.stringify(secret)).toString('base64');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ site: site.siteUrl(), username, tokens }));
  fs.renameSync(`${file}.tmp`, file);
}

// What the menu and the page show:
// { configured, available, loggedIn, username, loggingIn, persistent, problem }
function getStatus() {
  load();
  const configured = Boolean(site.oauthClientId());
  return {
    configured,
    available: configured && config.canReachSite(),
    loggedIn: session !== null,
    username: session ? session.username : null,
    loggingIn: pendingLogin !== null,
    // Whether the login is kept across restarts
    persistent: canEncrypt(),
    problem: loggedOutReason
  };
}

const base64url = buffer => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function pkce() {
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function callbackPage(title, text) {
  const escape = value => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]));
  return `<!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>${escape(title)}</title>` +
    '<style>body{font-family:system-ui,sans-serif;max-width:32em;margin:4em auto;padding:0 1em;line-height:1.6;color:#0f172a}</style>' +
    `</head><body><h1>${escape(title)}</h1><p>${escape(text)}</p></body></html>`;
}

// Listen on 127.0.0.1 for the browser's return from the site. Resolves with
// { port, result }: `result` resolves with the code, or rejects (an error of
// the site, a wrong state, a timeout, or a cancelled login).
function listenForCallback(state) {
  return new Promise((resolve, reject) => {
    let settle;
    const result = new Promise((done, failed) => {
      settle = { done, failed };
    });
    // Settled (cancelled, timed out) maybe before anyone waits for it
    result.catch(() => {});
    let finished = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== CALLBACK_PATH || finished) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const params = url.searchParams;
      if (params.get('state') !== state) {
        // Not the answer to this login (stale tab, or another page trying)
        res.end(callbackPage('ההתחברות לא הושלמה', 'הקישור הזה אינו שייך להתחברות הנוכחית. אפשר לסגור את הלשונית ולנסות שוב מהאפליקציה.'));
        return;
      }
      finished = true;
      if (params.get('error')) {
        const denied = params.get('error') === 'access_denied';
        res.end(callbackPage('ההתחברות לא הושלמה', denied ? 'הגישה לא אושרה. אפשר לסגור את הלשונית.' : 'האתר החזיר שגיאה. אפשר לסגור את הלשונית ולנסות שוב מהאפליקציה.'));
        settle.failed(new Error(denied ? 'הגישה לא אושרה באתר' : `האתר החזיר שגיאה: ${params.get('error_description') || params.get('error')}`));
        return;
      }
      const code = params.get('code');
      if (!code) {
        res.end(callbackPage('ההתחברות לא הושלמה', 'האתר לא החזיר קוד אישור. אפשר לסגור את הלשונית ולנסות שוב מהאפליקציה.'));
        settle.failed(new Error('האתר לא החזיר קוד אישור'));
        return;
      }
      res.end(callbackPage('ההתחברות הושלמה', 'אפשר לסגור את הלשונית ולחזור לאפליקציה.'));
      settle.done(code);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, result, settle }));
  });
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

// The token endpoint's answers that refuse the grant or the client (RFC 6749,
// 5.2); any other failure (a wrong path, a server error, rate limiting) says
// nothing about the account
const REFUSALS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client', 'access_denied']);

// Exchange `form` at the token endpoint for tokens. A refusal of the site is
// an AuthError; any other failure a SiteUnreachableError.
async function requestTokens(form) {
  const response = await remote.restPost('/oauth2/access_token', { client_id: site.oauthClientId(), ...form });
  const json = response.json || {};
  if (response.status !== 200 || !json.access_token) {
    if (REFUSALS.has(json.error)) {
      throw new remote.AuthError(json.error_description || json.message || json.error);
    }
    throw new remote.SiteUnreachableError(`תשובה לא צפויה מהאתר (קוד ${response.status})`);
  }
  return {
    accessToken: json.access_token,
    // Kept when the site sends none (it renews it with every use)
    refreshToken: json.refresh_token || form.refresh_token || null,
    expiresAt: Number.isFinite(json.expires_in) ? Date.now() + json.expires_in * 1000 : null
  };
}

// Log in, in the user's browser. Resolves with { username } once the site
// sent the user back and the tokens are stored; rejects with a message in
// Hebrew when the login fails, is cancelled or times out.
async function login() {
  const status = getStatus();
  if (!status.configured) {
    throw new Error('היישום של האפליקציה עדיין לא נרשם באתר, ולכן אי אפשר להתחבר');
  }
  if (!status.available) {
    throw new Error('במצב פיתוח האפליקציה אינה פונה לאתר');
  }
  if (pendingLogin) {
    throw new Error('ההתחברות כבר בתהליך: יש להשלים אותה בדפדפן');
  }
  const state = base64url(crypto.randomBytes(24));
  const { verifier, challenge } = pkce();
  const { server, port, result, settle } = await listenForCallback(state);
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
  const timer = setTimeout(() => settle.failed(new Error('ההתחברות לא הושלמה בזמן. אפשר לנסות שוב')), LOGIN_TIMEOUT_MS);
  // Cancelling counts also once the browser came back: the account is not
  // kept while the code is being exchanged or the profile read
  const attempt = { cancelled: false };
  const cancelled = () => Object.assign(new Error('ההתחברות בוטלה'), { cancelled: true });
  pendingLogin = {
    cancel: () => {
      attempt.cancelled = true;
      settle.failed(cancelled());
    }
  };
  events.emit('change');
  try {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: site.oauthClientId(),
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    });
    await config.openExternal(`${site.restUrl('/oauth2/authorize')}?${query}`);
    const code = await result;
    const tokens = await requestTokens({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
    const profile = await remote.restGet('/oauth2/resource/profile', { accessToken: tokens.accessToken });
    if (!profile || !profile.username) {
      throw new Error('האתר לא מסר את שם המשתמש');
    }
    if (attempt.cancelled) {
      throw cancelled();
    }
    session = { username: profile.username, ...tokens };
    loggedOutReason = null;
    save(session);
    return { username: session.username };
  } finally {
    clearTimeout(timer);
    pendingLogin = null;
    await closeServer(server);
    events.emit('change');
  }
}

function cancelLogin() {
  if (pendingLogin) {
    pendingLogin.cancel();
  }
}

// Forget the tokens, on this computer only: the access stays granted on the
// site until the user revokes it there (Special:OAuthManageMyGrants).
// `reason` (Hebrew): why the site logged the user out.
function logout(reason = null) {
  load();
  session = null;
  loggedOutReason = reason;
  save(null);
  events.emit('change');
}

async function renew() {
  const current = session;
  try {
    const tokens = await requestTokens({ grant_type: 'refresh_token', refresh_token: current.refreshToken });
    if (session !== current) {
      // Logged out (or in again) meanwhile
      throw new remote.AuthError('ההתחברות השתנתה');
    }
    session = { ...current, ...tokens };
    // Before it is used: the old refresh token no longer works
    save(session);
  } catch (error) {
    if (error instanceof remote.AuthError && session === current) {
      logout('ההתחברות לאתר פגה או בוטלה. יש להתחבר שוב');
    }
    throw error;
  }
}

// A valid access token, renewed if it is about to expire. Rejects with an
// AuthError when the user is not logged in or the site refused the renewal,
// and with a SiteUnreachableError when the site cannot be reached.
async function accessToken({ forceRenew = false } = {}) {
  load();
  if (!session) {
    throw new remote.AuthError('לא מחובר לאתר');
  }
  const expiring = session.expiresAt !== null && session.expiresAt - RENEW_BEFORE_MS <= Date.now();
  if ((forceRenew || expiring) && session.refreshToken) {
    if (!renewing) {
      renewing = renew().finally(() => {
        renewing = null;
      });
    }
    await renewing;
  }
  return session.accessToken;
}

// Call the action API as the user, with `call` (remote.apiGet or apiPost); a
// token the site refuses is renewed once. (A token refused without a refresh
// token to renew it logs the user out.) A refused token is refused before the
// site does anything, so calling again is safe also for an edit.
async function apiCall(call, params) {
  try {
    return await call(params, { accessToken: await accessToken() });
  } catch (error) {
    if (!(error instanceof remote.AuthError) || !session) {
      throw error;
    }
    if (!session.refreshToken) {
      logout('ההתחברות לאתר פגה או בוטלה. יש להתחבר שוב');
      throw error;
    }
    return call(params, { accessToken: await accessToken({ forceRenew: true }) });
  }
}

// GET the action API as the user
function apiGet(params) {
  return apiCall(remote.apiGet, params);
}

// POST to the action API as the user (an edit)
function apiPost(params) {
  return apiCall(remote.apiPost, params);
}

module.exports = { events, configure, getStatus, login, cancelLogin, logout, accessToken, apiGet, apiPost, CALLBACK_PATH, _internal: { pkce } };
