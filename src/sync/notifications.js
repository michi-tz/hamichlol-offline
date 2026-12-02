// The user's notifications on the site (Echo): fetched every so often while
// the user is logged in, whether or not the local wiki runs. See
// docs/sync-sketch.md, "הודעות".
//
// Like the site, they come in two kinds, fetched apart (so many of one kind
// never push the other out of the list): alerts ("התראות": mentions, thanks,
// ...) and messages ("הודעות": e.g. on the user's talk page).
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
// Of each kind, per request; and the requests per check: while a kind's last
// page holds only unread ones (they come first), its next page is fetched,
// so that unread ones beyond the first page are counted and shown
const FETCH_LIMIT = 25;
const MAX_PAGES = 8;
const SECTIONS = ['alert', 'message'];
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
function toItem(notification, localRead, section = notification.section) {
  const model = notification['*'] || {};
  const primary = model.links && model.links.primary && model.links.primary.url;
  const id = String(notification.id);
  const time = notification.timestamp || {};
  return {
    id,
    section: SECTIONS.includes(section) ? section : 'alert',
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
  const unreadOf = section => shown.filter(item => item.section === section && !item.read).length;
  return {
    loggedIn,
    items: shown,
    unread: shown.filter(item => !item.read).length,
    // { alert, message }
    unreadBySection: Object.fromEntries(SECTIONS.map(section => [section, unreadOf(section)])),
    lastCheck: mine ? lastCheck : null,
    checking: polling !== null,
    problem: mine ? problem : null
  };
}

// "3 התראות ו-2 הודעות", for the counts of each kind (none: left out)
function describeCounts(alerts, messages) {
  const parts = [];
  if (alerts) {
    parts.push(alerts === 1 ? 'התראה אחת' : `${alerts} התראות`);
  }
  if (messages) {
    parts.push(messages === 1 ? 'הודעה אחת' : `${messages} הודעות`);
  }
  // "ו" joins a word as it is, and a number with a hyphen
  return parts.length < 2 ? parts.join('') : `${parts[0]} ו${/^\d/.test(parts[1]) ? '-' : ''}${parts[1]}`;
}

function announce(fresh, firstCheck) {
  if (fresh.length === 0) {
    return;
  }
  const alerts = fresh.filter(item => item.section === 'alert').length;
  const messages = fresh.length - alerts;
  if (firstCheck) {
    config.notify({ title: 'אתר המכלול', body: `יש לך ${describeCounts(alerts, messages)} שלא נקראו` });
  } else if (fresh.length > 1) {
    config.notify({ title: 'אתר המכלול', body: `חדש באתר: ${describeCounts(alerts, messages)}` });
  } else {
    config.notify({ title: fresh[0].section === 'message' ? 'הודעה חדשה באתר המכלול' : 'התראה חדשה באתר המכלול', body: fresh[0].header });
  }
}

// The notifications of each kind, unread ones first: { alert: [...], message: [...] }
async function fetchLists() {
  const lists = Object.fromEntries(SECTIONS.map(section => [section, []]));
  // The sections to fetch, with where each goes on: null for its first page
  let next = Object.fromEntries(SECTIONS.map(section => [section, null]));
  for (let page = 0; page < MAX_PAGES && Object.keys(next).length > 0; page++) {
    const sections = Object.keys(next);
    const params = {
      action: 'query',
      meta: 'notifications',
      notprop: 'list|count',
      notformat: 'model',
      notsections: sections.join('|'),
      notgroupbysection: '1',
      notlimit: String(FETCH_LIMIT)
    };
    for (const section of sections) {
      // Unread ones first in each kind, so that the counts cover them even
      // when more than a page of them were read
      params[`not${section}unreadfirst`] = '1';
      if (next[section]) {
        params[`not${section}continue`] = next[section];
      }
    }
    const answer = await account.apiGet(params);
    const grouped = (answer.query && answer.query.notifications) || {};
    const following = {};
    for (const section of sections) {
      const result = grouped[section] || {};
      const list = result.list || [];
      lists[section].push(...list);
      // On only while this page ended with an unread one: the rest are read
      if (result.continue && list.length > 0 && !list[list.length - 1].read) {
        following[section] = result.continue;
      }
    }
    next = following;
  }
  return lists;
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
    const lists = await fetchLists();
    // Logged out, or in as someone else, while the answer was on its way:
    // nothing of it is shown or announced
    const now = account.getStatus();
    if (!now.loggedIn || now.username !== username) {
      return;
    }
    const state = userState(username);
    items = SECTIONS.flatMap(section => lists[section].map(notification => toItem(notification, state.read, section)))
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

// All of one kind (`section`), or of both
function markAllRead(section = null) {
  markRead(items.filter(item => !item.read && (!section || item.section === section)).map(item => item.id));
}

// The notification with `id`, or null
function find(id) {
  return items.find(item => item.id === String(id)) || null;
}

module.exports = {
  events, configure, start, stop, isRunning, checkNow, getStatus, markRead, markAllRead, find,
  POLL_INTERVAL_MS, SECTIONS, _internal: { plainText, toItem, describeCounts }
};
