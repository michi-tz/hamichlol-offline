// Local edits waiting to be uploaded to the site, and uploading them. See
// docs/sync-sketch.md, "4. העלאת עריכות".
//
// Finding them (scan): a page is edited locally when its current revision was
// made here, by a user of the local wiki or by an anonymous user of it (the
// wiki listens on 127.0.0.1 only). Imported revisions never are: importDump.php
// --no-local-users gives every named author of the site an external actor
// ("imported>name", with no local user), and an anonymous author of the site
// keeps the site's address, which is never the local wiki's own. Revisions of
// MediaWiki's own users (the main page the installer wrote) are not the user's.
//
// The base of an edit is the site's revision it was made on: the nearest
// revision before it (by rev_parent_id) that was not made here. Its id on the
// site is known from sync-pages.json only, while it is still the revision
// recorded there: the timestamps must match. A page made here has no such
// revision (a new page); any other mismatch leaves the base unknown, which
// counts as a conflict and is never sent.
//
// The base is fixed when the edit is first seen, and never read again from
// sync-pages.json: a later import changes what is recorded there (see the
// sketch, "עריכה ממתינה מול ייבוא חוזר"). Imports scan before they start
// (packages.js), so every edit is seen before an import can change the record.
// Later local edits of the page keep the base of the first one.
//
// Conflicts are marked by every scan, and kept until they are resolved:
//   - the site's revision recorded for the page is no longer the base (an
//     import brought another revision of the site, older or newer than the edit)
//   - the page's current revision is an imported one, newer than the edit,
//     which no longer shows
//
// Uploading (upload) is only ever asked for by the user. While it is being
// developed, the real site only takes it for UPLOAD_ALLOWED_TITLES. Each edit
// is sent only after the site confirmed that the page is still at the base
// (or, for a new page, that there is none), and with the base as baserevid.
// An uploaded edit is remembered as an anchor: which local revision became
// which revision of the site. It is then the base of later local edits.
//
// Scans and uploads run one at a time.

const { EventEmitter } = require('events');
const serverManager = require('../server-manager');
const syncState = require('./state');
const localWiki = require('./local-wiki');
const site = require('./site');
const remote = require('./remote-api');
const account = require('./account');

// While uploading is in development, the real site (no HAMICHLOL_SITE_URL)
// takes uploads to these pages only: the page the owner set aside for tests
// (see docs/sync-sketch.md, "דף לניסויים ברטוב"). Any other title is refused
// before anything is asked of the site.
const UPLOAD_ALLOWED_TITLES = ['משתמש:מוטי בוט/ניסויים'];

// The change tag uploaded edits carry: none until the site defines one (an
// edit with a tag the site does not know fails)
const EDIT_TAG = null;

// The local wiki's own users, whose revisions are not the user's edits
// (MediaWiki's $wgReservedUsernames that write pages)
const SYSTEM_USERS = [
  'MediaWiki default', 'Maintenance script', 'Conversion script', 'Template namespace initialisation script',
  'Delete page script', 'Move page script', 'Command line script', 'ScriptImporter', 'Unknown user'
];
// The local wiki's anonymous users: it listens on 127.0.0.1 only. (::1 as
// MediaWiki writes it, in case a request ever comes that way.)
const LOCAL_ADDRESSES = ['127.0.0.1', '0:0:0:0:0:0:0:1'];

// The first line of the scan's SQL file (sql.php skips lines that start with
// "--"); the fake PHP of the tests knows the query by it
const SCAN_MARKER = '-- outbox: local edits';

// Why an edit cannot be uploaded as it is
const CONFLICTS = {
  baseUnknown: 'לא ידוע על איזו גרסה של הדף באתר נעשתה העריכה',
  siteRevisionImported: 'גרסה אחרת של הדף יובאה מהאתר אחרי העריכה',
  newerImported: 'גרסה חדשה יותר של הדף יובאה מהאתר אחרי העריכה, והיא מוצגת במקומה',
  changedOnSite: 'הדף השתנה באתר מאז הגרסה שעליה נעשתה העריכה',
  existsOnSite: 'כבר יש באתר דף בשם הזה',
  deletedOnSite: 'הדף נמחק מהאתר'
};

// The site's errors of an edit that mean a conflict
const CONFLICT_ERRORS = {
  editconflict: 'changedOnSite',
  pagedeleted: 'deletedOnSite',
  missingtitle: 'deletedOnSite',
  articleexists: 'existsOnSite'
};

// Emits 'change' when the list changes, or a scan or an upload starts or ends
const events = new EventEmitter();

let config = { editTag: EDIT_TAG };
// What runs now: 'scan', 'upload' or null
let busy = null;
// Why the last scan failed (Hebrew), until one succeeds
let scanProblem = null;
let queue = Promise.resolve();

function configure(options) {
  config = { ...config, ...options };
}

function dataPath() {
  return serverManager.getPaths().dataPath;
}

// Run `task` after whatever runs now
function serial(name, task) {
  const run = queue.then(async () => {
    busy = name;
    events.emit('change');
    try {
      return await task();
    } finally {
      busy = null;
      events.emit('change');
    }
  });
  queue = run.catch(() => {});
  return run;
}

// Whether `title` may be uploaded: any title of a test site (the tests' fake
// site, HAMICHLOL_SITE_URL), only UPLOAD_ALLOWED_TITLES of the real site,
// whatever address it is reached at
function uploadAllowed(title) {
  let host = null;
  try {
    host = new URL(site.siteUrl()).hostname;
  } catch (error) {
    // Not an address: taken as the real site
  }
  return (host !== null && !site.SITE_HOSTS.includes(host)) || UPLOAD_ALLOWED_TITLES.includes(title);
}

// What the page and the menu show: { pending, conflicts, entries, busy, problem }
function getStatus() {
  const { entries } = syncState.readOutbox(dataPath());
  const list = Object.values(entries)
    .sort((a, b) => String(a.firstSeen).localeCompare(String(b.firstSeen)) || a.title.localeCompare(b.title))
    .map(entry => ({ ...entry, conflictMessage: entry.conflict ? CONFLICTS[entry.conflict] || entry.conflict : null }));
  return {
    pending: list.filter(entry => entry.status === 'pending').length,
    conflicts: list.filter(entry => entry.status === 'conflict').length,
    entries: list,
    busy,
    problem: scanProblem
  };
}

// ---------------------------------------------------------------------------
// Finding the local edits
// ---------------------------------------------------------------------------

// Whether the actor `alias` is the user's, here
function localActor(alias) {
  const list = values => values.map(localWiki.sqlString).join(', ');
  return `(${alias}.actor_user IS NOT NULL OR ${alias}.actor_name IN (${list(LOCAL_ADDRESSES)})) ` +
    `AND ${alias}.actor_name NOT IN (${list(SYSTEM_USERS)})`;
}

// One statement: every revision made here, with its page and the time of the
// revision before it ('local' rows); and the current revision of the pages in
// `pageIds`, those with edits recorded ('page' rows). Texts as HEX(): sql.php
// cannot print text that is not valid UTF-8 as JSON.
function scanStatement(pageIds) {
  const local = "SELECT 'local' AS kind, r.rev_id, r.rev_parent_id, r.rev_timestamp, p.page_id, p.page_namespace, " +
    'HEX(p.page_title) AS title, p.page_latest, HEX(c.comment_text) AS summary, pr.rev_timestamp AS parent_timestamp ' +
    'FROM /*_*/actor a JOIN /*_*/revision r ON r.rev_actor = a.actor_id JOIN /*_*/page p ON p.page_id = r.rev_page ' +
    'LEFT JOIN /*_*/comment c ON c.comment_id = r.rev_comment_id LEFT JOIN /*_*/revision pr ON pr.rev_id = r.rev_parent_id ' +
    `WHERE ${localActor('a')}`;
  const ids = pageIds.map(Number).filter(Number.isInteger);
  const pages = ids.length === 0 ? '' :
    " UNION ALL SELECT 'page', r.rev_id, r.rev_parent_id, r.rev_timestamp, p.page_id, p.page_namespace, HEX(p.page_title), " +
    'p.page_latest, NULL, NULL FROM /*_*/page p JOIN /*_*/revision r ON r.rev_id = p.page_latest ' +
    `WHERE p.page_id IN (${ids.join(', ')})`;
  return `${local}${pages};`;
}

// The base of the local revision `top` (a 'local' row): { base, baseUnknown }.
// `local`: the local revisions by id; `anchor`: the page's last upload;
// `record`: what sync-pages.json records for the page.
function findBase(top, local, anchor, record) {
  let revision = top;
  // Each local revision at most once, so a loop in the data cannot hang it
  for (let step = 0; step <= local.size; step++) {
    const parentId = Number(revision.rev_parent_id);
    if (anchor && parentId === anchor.localRev) {
      return { base: { rev: anchor.siteRev, timestamp: anchor.siteTimestamp }, baseUnknown: false };
    }
    if (!parentId) {
      // Made here: a new page
      return { base: null, baseUnknown: false };
    }
    const parent = local.get(parentId);
    if (parent) {
      revision = parent;
      continue;
    }
    // The nearest revision not made here, which came from the site
    const timestamp = localWiki.isoTimestamp(revision.parent_timestamp);
    if (record && timestamp && record.timestamp === timestamp) {
      return { base: { rev: record.rev, timestamp: record.timestamp }, baseUnknown: false };
    }
    return { base: null, baseUnknown: true };
  }
  return { base: null, baseUnknown: true };
}

function markConflict(entry, reason) {
  if (entry.status !== 'conflict') {
    entry.status = 'conflict';
    entry.conflict = reason;
  }
}

async function runScan() {
  const status = serverManager.getStatus();
  // No real wiki in dev mode; nothing to read while the servers are off
  if (status.devMode || !status.running) {
    return;
  }
  const folder = dataPath();
  const outbox = syncState.readOutbox(folder);
  const before = JSON.stringify(outbox);
  const recorded = Object.values(outbox.entries);
  const rows = localWiki.parseRows(await localWiki.runSql([SCAN_MARKER, scanStatement(recorded.map(entry => entry.pageId))]));
  const local = new Map();
  const pages = new Map();
  for (const row of rows) {
    if (row.kind === 'local') {
      local.set(Number(row.rev_id), row);
    } else {
      pages.set(Number(row.page_id), row);
    }
  }
  const tops = [...local.values()].filter(row => Number(row.rev_id) === Number(row.page_latest));
  if (tops.length === 0 && recorded.length === 0) {
    return;
  }
  const names = await localWiki.namespaceNames();
  const titleOf = row => {
    const name = names[Number(row.page_namespace)];
    const title = localWiki.fromHex(row.title).replace(/_/g, ' ');
    return name ? `${name}:${title}` : title;
  };
  const known = syncState.readPages(folder);
  const now = new Date().toISOString();
  const seen = new Set();

  // Pages whose current revision was made here
  for (const top of tops) {
    const title = titleOf(top);
    const localRev = Number(top.rev_id);
    const anchor = outbox.anchors[title];
    if (anchor && anchor.localRev === localRev) {
      // Uploaded as it is
      continue;
    }
    seen.add(title);
    const summary = localWiki.fromHex(top.summary) || '';
    const localTimestamp = localWiki.isoTimestamp(top.rev_timestamp);
    let entry = outbox.entries[title];
    if (entry && entry.pageId === Number(top.page_id)) {
      // Edited again: the newest text goes up, on the base of the first edit
      Object.assign(entry, { ns: Number(top.page_namespace), localRev, localTimestamp, summary });
    } else {
      const { base, baseUnknown } = findBase(top, local, anchor, known[title]);
      entry = {
        title,
        ns: Number(top.page_namespace),
        pageId: Number(top.page_id),
        localRev,
        localTimestamp,
        summary,
        base,
        baseUnknown,
        status: baseUnknown ? 'conflict' : 'pending',
        conflict: baseUnknown ? 'baseUnknown' : null,
        lastError: null,
        firstSeen: now
      };
      outbox.entries[title] = entry;
    }
    // An import since brought another revision of the site
    const record = known[title];
    if (record && (!entry.base || record.rev !== entry.base.rev)) {
      markConflict(entry, 'siteRevisionImported');
    }
  }

  // Recorded edits that are no longer the page's current revision
  for (const [title, entry] of Object.entries(outbox.entries)) {
    if (seen.has(title)) {
      continue;
    }
    const page = pages.get(entry.pageId);
    const anchor = outbox.anchors[title];
    if (!page || titleOf(page) !== title || (anchor && anchor.localRev === Number(page.rev_id))) {
      // Deleted (or moved away) here, or uploaded
      delete outbox.entries[title];
      continue;
    }
    // An imported revision, newer than the edit, is current: the edit stays
    // in the page's history (localRev)
    markConflict(entry, 'newerImported');
  }

  if (JSON.stringify(outbox) !== before) {
    syncState.writeOutbox(folder, outbox);
  }
}

// Look for local edits, and mark conflicts. Resolves when done; rejects with
// a message (Hebrew) when the local wiki could not be read.
function scan() {
  return serial('scan', async () => {
    try {
      await runScan();
      scanProblem = null;
    } catch (error) {
      scanProblem = `לא ניתן לבדוק את העריכות המקומיות: ${error.message}`;
      throw error;
    }
  });
}

// ---------------------------------------------------------------------------
// Uploading
// ---------------------------------------------------------------------------

function updateEntry(title, change) {
  const outbox = syncState.readOutbox(dataPath());
  const entry = outbox.entries[title];
  if (entry) {
    change(entry, outbox);
    syncState.writeOutbox(dataPath(), outbox);
  }
  return entry;
}

function conflictResult(title, reason) {
  updateEntry(title, entry => {
    entry.status = 'conflict';
    entry.conflict = reason;
    entry.lastError = null;
  });
  return { title, result: 'conflict', reason, message: CONFLICTS[reason] };
}

// The site's current revision of `title`: { revid, timestamp }, or null when
// there is no such page
async function siteRevision(title) {
  const answer = await account.apiGet({ action: 'query', prop: 'revisions', titles: title, rvprop: 'ids|timestamp' });
  const page = answer.query && answer.query.pages && answer.query.pages[0];
  if (!page || page.invalid) {
    throw new remote.ApiError('invalidtitle', `האתר לא קיבל את שם הדף ${title}`);
  }
  if (page.missing || !page.revisions || page.revisions.length === 0) {
    return null;
  }
  return { revid: page.revisions[0].revid, timestamp: page.revisions[0].timestamp };
}

async function csrfToken() {
  const answer = await account.apiGet({ action: 'query', meta: 'tokens', type: 'csrf' });
  return answer.query.tokens.csrftoken;
}

// Upload the edit `entry` (its status is pending). `session.token` holds the
// edit token of the batch. Resolves with the result of the title; throws what
// stops the batch (the site cannot be reached, the account was refused).
async function uploadEntry(entry, session) {
  const { title } = entry;
  const { text } = await localWiki.revisionText(entry.localRev);
  const current = await siteRevision(title);
  if (!entry.base && current) {
    return conflictResult(title, 'existsOnSite');
  }
  if (entry.base && !current) {
    return conflictResult(title, 'deletedOnSite');
  }
  if (entry.base && current.revid !== entry.base.rev) {
    return conflictResult(title, 'changedOnSite');
  }

  const params = { action: 'edit', title, text, summary: entry.summary || '', assert: 'user' };
  if (entry.base) {
    // The site checks again, should the page change in the meantime
    Object.assign(params, { baserevid: String(entry.base.rev), basetimestamp: entry.base.timestamp, nocreate: '1' });
  } else {
    params.createonly = '1';
  }
  if (config.editTag) {
    params.tags = config.editTag;
  }
  let answer;
  for (let attempt = 0; ; attempt++) {
    if (!session.token) {
      session.token = await csrfToken();
    }
    try {
      answer = await account.apiPost({ ...params, token: session.token });
      break;
    } catch (error) {
      // An edit token the site no longer takes (its session changed): once more
      if (error instanceof remote.ApiError && error.code === 'badtoken' && attempt === 0) {
        session.token = null;
        continue;
      }
      if (error instanceof remote.ApiError && CONFLICT_ERRORS[error.code]) {
        return conflictResult(title, CONFLICT_ERRORS[error.code]);
      }
      throw error;
    }
  }
  const edit = answer.edit || {};
  if (edit.result !== 'Success') {
    // Stopped by an extension of the site (a captcha, an edit filter)
    throw new remote.ApiError(edit.result || 'unknown', `האתר לא שמר את העריכה${edit.info ? `: ${edit.info}` : ''}`);
  }
  // The text the site has now: the new revision, or the base when the edit
  // changed nothing (the text was already there)
  const unchanged = Boolean(edit.nochange) && current !== null;
  const siteRev = unchanged ? current.revid : edit.newrevid;
  const siteTimestamp = unchanged ? current.timestamp : edit.newtimestamp;
  // The anchor first: once it is kept, the edit is not pending, whatever
  // happens next. (Should the app stop before it is kept, the edit is still
  // pending on a base the site has moved on from: a conflict, never a second
  // upload.)
  updateEntry(title, (unused, outbox) => {
    delete outbox.entries[title];
    outbox.anchors[title] = { localRev: entry.localRev, siteRev, siteTimestamp };
  });
  if (!unchanged) {
    syncState.setPageRevision(dataPath(), title, siteRev, siteTimestamp);
  }
  return { title, result: 'uploaded', siteRev, nochange: unchanged };
}

// Upload the pending edits of `titles`, as the user asked. Rejects (Hebrew)
// when nothing can be uploaded now; otherwise resolves with a result for each
// title: { title, result, message } where result is
//   'uploaded'  sent (siteRev: the site's revision now; nochange: the site
//               already had the text)
//   'conflict'  not sent: the edit must be resolved first (reason)
//   'refused'   not sent: not allowed (the experiments page only, for now)
//   'failed'    not sent: the site refused it (protected page, blocked user,
//               ...) or it could not be read here; it stays pending
//   'notTried'  not sent: an earlier title stopped the batch (the site could
//               not be reached, or refused the account)
function upload(titles) {
  return serial('upload', async () => {
    const status = serverManager.getStatus();
    if (status.devMode) {
      throw new Error('במצב פיתוח האפליקציה אינה מעלה עריכות לאתר');
    }
    if (status.syncBlocked) {
      throw new Error(status.syncBlocked.message);
    }
    if (!status.running) {
      throw new Error('יש להפעיל את השרתים לפני העלאת עריכות');
    }
    if (!account.getStatus().loggedIn) {
      throw new Error('יש להתחבר לאתר לפני העלאת עריכות');
    }
    // The edits as they are now: the newest local text, and conflicts marked
    await runScan();

    const results = [];
    const session = { token: null };
    let stopped = null;
    for (const title of [...new Set(titles)]) {
      if (stopped) {
        results.push({ title, result: 'notTried', message: stopped });
        continue;
      }
      if (!uploadAllowed(title)) {
        results.push({ title, result: 'refused', message: `בשלב הפיתוח אפשר להעלות עריכות לאתר רק בדף ${UPLOAD_ALLOWED_TITLES.join(', ')}` });
        continue;
      }
      const entry = syncState.readOutbox(dataPath()).entries[title];
      if (!entry) {
        results.push({ title, result: 'failed', message: 'אין בדף הזה עריכה מקומית שממתינה להעלאה' });
        continue;
      }
      if (entry.status === 'conflict') {
        results.push({ title, result: 'conflict', reason: entry.conflict, message: CONFLICTS[entry.conflict] || entry.conflict });
        continue;
      }
      try {
        results.push(await uploadEntry(entry, session));
      } catch (error) {
        const message = error instanceof remote.AuthError ? `האתר לא קיבל את ההתחברות: ${error.message}` : error.message;
        updateEntry(title, current => {
          current.lastError = { at: new Date().toISOString(), message };
        });
        results.push({ title, result: 'failed', message });
        if (error instanceof remote.SiteUnreachableError || error instanceof remote.AuthError) {
          stopped = message;
        }
      }
    }
    return results;
  });
}

module.exports = {
  events, configure, scan, upload, getStatus, UPLOAD_ALLOWED_TITLES, EDIT_TAG, CONFLICTS,
  _internal: { scanStatement, findBase, uploadAllowed, SCAN_MARKER, LOCAL_ADDRESSES, SYSTEM_USERS }
};
