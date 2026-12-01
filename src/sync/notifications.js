// The user's notifications on the site (Echo): fetched every so often while
// the user is logged in, whether or not the local wiki runs. See
// docs/sync-sketch.md, "הודעות".
//
// - What is shown comes from the site and is treated as text: the formatted
//   header and body are stripped of markup, and only links to the site itself
//   are opened.
// - "Read" is kept on this computer only for now (notifications.json): marking
//   it on the site writes to it, which belongs to uploading (stage 7).
// - New unread notifications are announced (`notify`): one summary for the
//   first check after a login, then one per check.
// - A failed check is tried again sooner (from a minute, doubling up to the
//   regular interval); it never logs the user out by itself (see account.js).

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const site = require('./site');
const remote = require('./remote-api');
const account = require('./account');
const { decodeEntities } = require('./export-reader');

const STATE_FILE = 'notifications.json';
const POLL_INTERVAL_MS = 15 * 60 * 1000;
const RETRY_FIRST_MS = 60 * 1000;
const FETCH_LIMIT = 50;
// Ids remembered as read or seen, per user
const MAX_REMEMBERED = 1000;

const events = new EventEmitter();

let config = {
  dataPath: () => null,
  // Announce new notifications: ({ title, body }) => void
  notify: () => {},
  intervalMs: POLL_INTERVAL_MS
};

let items = [];
// Whose notifications `items` are
let itemsUser = null;
let lastCheck = null;
let problem = null;
let timer = null;
let polling = null;
let failures = 0;
let running = false;

function configure(options) {
  stop();
  config = { ...config, ...options };
  items = [];
  lastCheck = null;
  problem = null;
  failures = 0;
}

function stateFile() {
  const dir = config.dataPath();
  return dir ? path.join(dir, STATE_FILE) : null;
}

// { [username]: { read: [ids], seen: [ids] } }
function readState() {
  const file = stateFile();
  try {
    return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  } catch (error) {
    return {};
  }
}

function userState(username) {
  const all = readState();
  const mine = all[username] || {};
  return { read: new Set(mine.read || []), seen: new Set(mine.seen || []), known: Boolean(all[username]) };
}

function writeUserState(username, { read, seen }) {
  const file = stateFile();
  if (!file) {
    return;
  }
  const all = readState();
  all[username] = { read: [...read].slice(-MAX_REMEMBERED), seen: [...seen].slice(-MAX_REMEMBERED) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(all));
  fs.renameSync(`${file}.tmp`, file);
}

// The text of the site's formatted header or body: no markup, no entities
function plainText(html) {
  if (typeof html !== 'string') {
    return '';
  }
  return decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

function fallbackUrl() {
  return `${site.siteUrl()}/w/index.php?title=${encodeURIComponent('Special:Notifications')}`;
}

// One notification of the API's answer (notformat=model), as shown
function toItem(notification, localRead) {
  const model = notification['*'] || {};
  const primary = model.links && model.links.primary && model.links.primary.url;
  const id = String(notification.id);
  const time = notification.timestamp || {};
  return {
    id,
    header: plainText(model.header) || plainText(model.compactHeader) || 'הודעה',
    body: plainText(model.body),
    url: primary && site.isSiteUrl(primary) ? primary : fallbackUrl(),
    timestamp: time.utciso8601 || (time.utcunix ? new Date(Number(time.utcunix) * 1000).toISOString() : null),
    agent: notification.agent && notification.agent.name ? String(notification.agent.name) : null,
    read: Boolean(notification.read) || localRead.has(id)
  };
}

function getStatus() {
  const { loggedIn, username } = account.getStatus();
  // Never another user's list, nor what failed for them
  const mine = loggedIn && itemsUser === username;
  const shown = mine ? items : [];
  return {
    loggedIn,
    items: shown,
    unread: shown.filter(item => !item.read).length,
    lastCheck: mine ? lastCheck : null,
    checking: polling !== null,
    problem: mine ? problem : null
  };
}

function announce(fresh, firstCheck) {
  if (fresh.length === 0) {
    return;
  }
  if (firstCheck || fresh.length > 1) {
    const count = fresh.length;
    config.notify({
      title: 'אתר המכלול',
      body: firstCheck ? (count === 1 ? 'יש לך הודעה אחת שלא נקראה' : `יש לך ${count} הודעות שלא נקראו`) : `${count} הודעות חדשות`
    });
    return;
  }
  config.notify({ title: 'הודעה חדשה באתר המכלול', body: fresh[0].header });
}

async function check() {
  const { loggedIn, username } = account.getStatus();
  if (!loggedIn) {
    items = [];
    itemsUser = null;
    problem = null;
    return;
  }
  if (itemsUser !== username) {
    items = [];
    lastCheck = null;
    problem = null;
    itemsUser = username;
  }
  try {
    const answer = await account.apiGet({
      action: 'query',
      meta: 'notifications',
      notprop: 'list|count',
      notformat: 'model',
      notsections: 'alert|message',
      notlimit: String(FETCH_LIMIT)
    });
    const state = userState(username);
    const list = (answer.query && answer.query.notifications && answer.query.notifications.list) || [];
    items = list.map(notification => toItem(notification, state.read))
      .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    const fresh = items.filter(item => !item.read && !state.seen.has(item.id));
    announce(fresh, !state.known);
    for (const item of items) {
      state.seen.add(item.id);
    }
    writeUserState(username, state);
    lastCheck = new Date().toISOString();
    problem = null;
    failures = 0;
  } catch (error) {
    if (error instanceof remote.AuthError && !account.getStatus().loggedIn) {
      // The site refused the account, and account.js logged the user out
      problem = null;
      return;
    }
    // Refused although still logged in (e.g. a blocked user), or unreachable
    problem = error instanceof remote.AuthError ? `האתר לא קיבל את ההתחברות: ${error.message}` : error.message;
    failures += 1;
  }
}

function schedule() {
  clearTimeout(timer);
  timer = null;
  if (!running) {
    return;
  }
  const delay = failures > 0 ? Math.min(config.intervalMs, RETRY_FIRST_MS * 2 ** (failures - 1)) : config.intervalMs;
  timer = setTimeout(() => {
    checkNow();
  }, delay);
  if (timer.unref) {
    timer.unref();
  }
}

// Check now (and then on schedule). Checks never overlap: a check asked for
// while one runs gets that one.
function checkNow() {
  if (!polling) {
    polling = check().finally(() => {
      polling = null;
      schedule();
      events.emit('change');
    });
    events.emit('change');
  }
  return polling;
}

// Start checking (at once, then every interval) while the user is logged in
function start() {
  if (running || !account.getStatus().loggedIn) {
    return;
  }
  running = true;
  checkNow();
}

function stop() {
  running = false;
  clearTimeout(timer);
  timer = null;
}

function isRunning() {
  return running;
}

function markRead(ids) {
  const { loggedIn, username } = account.getStatus();
  if (!loggedIn) {
    return;
  }
  const state = userState(username);
  for (const id of ids) {
    state.read.add(String(id));
  }
  writeUserState(username, state);
  items = items.map(item => (state.read.has(item.id) ? { ...item, read: true } : item));
  events.emit('change');
}

function markAllRead() {
  markRead(items.filter(item => !item.read).map(item => item.id));
}

// The notification with `id`, or null
function find(id) {
  return items.find(item => item.id === String(id)) || null;
}

module.exports = {
  events, configure, start, stop, isRunning, checkNow, getStatus, markRead, markAllRead, find,
  POLL_INTERVAL_MS, _internal: { plainText, toItem }
};
