// Local edits waiting to be uploaded to the site, and uploading them. See
// docs/sync-sketch.md, "4. העלאת עריכות".
//
// Finding them (scan): a page is edited locally when its current revision was
// made here, by a user of the local wiki or by an anonymous user of it (the
// wiki listens on 127.0.0.1 only). Imported revisions are not: importDump.php
// --no-local-users gives every named author of the site an external actor
// ("imported>name", with no local user), and an anonymous author of the site
// keeps the site's address, which has no local user either. A revision whose
// time and SHA-1 are those sync-pages.json records for the page is the
// imported one, whoever its author (also a site's author shown as 127.0.0.1).
// Revisions of MediaWiki's own users (system users: the main page the
// installer wrote, the double redirect fixer, ...) are not the user's.
//
// The base of an edit is the site's revision it was made on: the nearest
// revision before it (by rev_parent_id) that was not made here. Its id on the
// site is known from sync-pages.json only, while it is still the revision
// recorded there: the time, and the SHA-1 where the record has one, must
// match. A page made here has no such revision (a new page); any other
// mismatch leaves the base unknown, which counts as a conflict and is never
// sent.
//
// The base is fixed when the edit is first seen, and never read again from
// sync-pages.json: a later import changes what is recorded there (see the
// sketch, "עריכה ממתינה מול ייבוא חוזר"). Imports scan before they start
// (packages.js), so every edit is seen before an import can change the record.
// Later local edits of the page keep the base of the first one. The one
// exception: an edit whose base was never known gets it once the record
// matches its nearest imported revision by time and SHA-1 both (an import cut
// off before it recorded its pages leaves such edits).
//
// Conflicts are marked by every scan, and kept until they are resolved:
//   - the site's revision recorded for the page is no longer the base (an
//     import brought another revision of the site, older or newer than the edit)
//   - the page's current revision is an imported one, newer than the edit,
//     which no longer shows
// An edit that has a base, or a conflict, is never dropped: when its page is
// deleted or moved away here (pageGone), or another page took its title
// (pageReplaced), it is kept, not uploadable, until its page is back.
//
// Uploading (upload) is only ever asked for by the user. While it is being
// developed, the real site only takes it for UPLOAD_ALLOWED_TITLES. Each edit
// is sent at once, with the base as baserevid (createonly for a new page), and
// the site decides: it saves it, merges it with a change made there since, or
// answers a conflict (the owner's decision, 7 December 2026). What it saved is
// then checked by one query: an edit is remembered as an anchor (which local
// revision became which revision of the site, the base of later local edits)
// only when the site's revision has the local text and was made on the base.
// Otherwise it is a merged upload, and the page is imported again from the
// site (refreshing; the pending re-imports are kept in sync-outbox.json).
//
// Scans and uploads run one at a time.

const crypto = require('crypto');
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const serverManager = require('../server-manager');
const syncState = require('./state');
const localWiki = require('./local-wiki');
const site = require('./site');
const remote = require('./remote-api');
const account = require('./account');

// While uploading is in development, the real site takes uploads to these
// pages only: the page the owner set aside for tests (see
// docs/sync-sketch.md, "דף לניסויים ברטוב"). Any other title is refused
// before anything is asked of the site. Only a site on this computer (the
// tests' fake site) takes any title: see uploadAllowed().
const UPLOAD_ALLOWED_TITLES = ['משתמש:מוטי בוט/ניסויים'];
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

// The change tag uploaded edits carry: none until the site defines one (an
// edit with a tag the site does not know fails)
const EDIT_TAG = null;

// MediaWiki marks its system users (User::newSystemUser) with this token,
// whatever their names (some are messages, in the wiki's language)
const SYSTEM_USER_TOKEN = '*** INVALID ***';
// And those of $wgReservedUsernames that write pages, also when they have no
// user of their own
const SYSTEM_USERS = [
  'MediaWiki default', 'Maintenance script', 'Conversion script', 'Template namespace initialisation script',
  'Delete page script', 'Move page script', 'Command line script', 'ScriptImporter', 'Unknown user'
];
// The local wiki's anonymous users: it listens on 127.0.0.1 only. (::1 as
// MediaWiki writes it, in case a request ever comes that way.)
const LOCAL_ADDRESSES = ['127.0.0.1', '0:0:0:0:0:0:0:1'];

// The first line of the scan's SQL files (sql.php skips lines that start with
// "--"); the fake PHP of the tests knows the queries by them
const SCAN_MARKER = '-- outbox: local edits';
const CHAIN_MARKER = '-- outbox: earlier local edits';

// Why an edit cannot be uploaded as it is
const CONFLICTS = {
  baseUnknown: 'לא ידוע על איזו גרסה של הדף באתר נעשתה העריכה',
  siteRevisionImported: 'גרסה אחרת של הדף יובאה מהאתר אחרי העריכה',
  newerImported: 'גרסה חדשה יותר של הדף יובאה מהאתר אחרי העריכה, והיא מוצגת במקומה',
  changedOnSite: 'האתר לא שמר את העריכה: בדף שבאתר יש, מאז הגרסה שעליה היא נעשתה, שינויים שחופפים לשינויים שלה',
  existsOnSite: 'כבר יש באתר דף בשם הזה',
  deletedOnSite: 'הדף נמחק מהאתר',
  // Kept by the first versions of the upload, which took a merge for a conflict
  mergedOnSite: 'האתר מיזג את העריכה עם שינוי אחר שנעשה בו בינתיים. יש לייבא את הדף מחדש לפני העלאה נוספת',
  pageGone: 'הדף נמחק או הועבר בוויקי המקומי',
  pageReplaced: 'בשם הדף יש עכשיו דף אחר בוויקי המקומי (למשל הפניה שנשארה אחרי העברה)'
};

// The conflicts the user can resolve in the local wiki's own edit page
// (prepareResolution): the edit's text against a revision of the site
// imported here. Not a page the site deleted (nothing to merge with), nor a
// new page whose title the site has (another page, not a version of this
// one), nor an edit whose page is gone here (pageState).
const RESOLVABLE = ['changedOnSite', 'siteRevisionImported', 'newerImported', 'baseUnknown'];

// The site's errors of an edit that mean a conflict
const CONFLICT_ERRORS = {
  editconflict: 'changedOnSite',
  pagedeleted: 'deletedOnSite',
  missingtitle: 'deletedOnSite',
  articleexists: 'existsOnSite'
};
// The site's errors that every following edit would get too: the batch stops
const STOP_ERRORS = ['assertuserfailed', 'readonly', 'ratelimited', 'blocked', 'autoblocked'];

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

// Whether `title` may be uploaded: any title of a site on this computer (the
// tests' fake site, HAMICHLOL_SITE_URL), and only UPLOAD_ALLOWED_TITLES of
// any other, whatever its address (the real site under another name, an IP
// address, a trailing dot)
function uploadAllowed(title) {
  return !restricted() || UPLOAD_ALLOWED_TITLES.includes(title);
}

// Whether uploads are limited to UPLOAD_ALLOWED_TITLES now: on any site not
// on this computer
function restricted() {
  let host = null;
  try {
    host = new URL(site.siteUrl()).hostname;
  } catch (error) {
    // Not an address: as any other site
  }
  return !LOOPBACK_HOSTS.includes(host);
}

// Whether `entry` may be sent now
function uploadable(entry) {
  return entry.status === 'pending' && !entry.pageState;
}

function reasonOf(entry) {
  return entry.pageState || entry.conflict;
}

// Whether the conflict of `entry` can be resolved in the local edit page
function resolvable(entry) {
  return Boolean(entry) && entry.status === 'conflict' && !entry.pageState && RESOLVABLE.includes(entry.conflict);
}

// What the page and the menu show: { pending, conflicts, entries, busy,
// problem, refreshes (the uploads the site merged, and their re-import: see
// refreshPages), refreshing (a re-import runs), refreshNote (what it waits
// for) }
function getStatus() {
  const { entries, refreshes, resolved } = syncState.readOutbox(dataPath());
  const list = Object.values(entries)
    .sort((a, b) => String(a.firstSeen).localeCompare(String(b.firstSeen)) || a.title.localeCompare(b.title))
    .map(entry => ({
      ...entry,
      conflictMessage: reasonOf(entry) ? CONFLICTS[reasonOf(entry)] || reasonOf(entry) : null,
      uploadable: uploadable(entry),
      resolvable: resolvable(entry),
      allowed: uploadAllowed(entry.title),
      resolvedKind: resolvedKindOf(entry, resolved)
    }));
  return {
    restricted: restricted(),
    pending: list.filter(uploadable).length,
    conflicts: list.filter(entry => !uploadable(entry)).length,
    entries: list,
    busy,
    problem: scanProblem,
    refreshes: Object.values(refreshes).sort((a, b) => String(a.at).localeCompare(String(b.at))),
    refreshing: refreshRunning > 0,
    refreshNote
  };
}

// The kind of form a conflict of the edit `entry` was resolved in
// (recordResolution), or null
function resolvedKindOf(entry, resolved) {
  const record = resolved[String(entry.pageId)];
  return record && RESOLVED_KINDS.includes(record.kind) ? record.kind : null;
}

// The kinds recordResolution keeps, by what an upload does to the site's
// text: forms in which saving put the user's text over the site's
// ('overwrite', 'replace') or one not known ('unknown', taken for an
// overwrite), then TwoColConflict's screen ('columns'). A merge adds nothing.
const RESOLVED_STRENGTH = { overwrite: 2, replace: 2, unknown: 2, columns: 1 };
const RESOLVED_KINDS = Object.keys(RESOLVED_STRENGTH);

// Record that the edit of `title` was saved in resolving its conflict, from
// a form of the kind `kind` (RESOLVED_KINDS; a merge, or anything else, adds
// nothing). Kept with the edit, by its page, across restarts, until the edit
// is no longer waiting: the strongest kind of every resolution of it, since
// what a later save carries on (an edit of the page made since, a move, a
// second resolution that merges) still has the text saved in that form above
// the same base. The review of 8e1103a, 14 December 2026. What "the edit" is:
// the local revisions of the page above the site's revision last taken here
// (an upload, an import): forgotten when an upload of it went through
// (uploaded, mergedUpload, settleHere), and in a scan once the page has no
// edit waiting nor one given up on (forgetDismissed keeps those until the
// site's revision is the page's current one again: an edit made after a
// discard takes the given-up changes along).
function recordResolution(title, kind) {
  return serial('resolution', async () => {
    const outbox = syncState.readOutbox(dataPath());
    const entry = typeof title === 'string' ? outbox.entries[title] : null;
    if (!entry || !RESOLVED_KINDS.includes(kind)) {
      return;
    }
    const key = String(entry.pageId);
    const kept = outbox.resolved[key];
    if (!kept || !RESOLVED_KINDS.includes(kept.kind) || RESOLVED_STRENGTH[kind] > RESOLVED_STRENGTH[kept.kind]) {
      outbox.resolved[key] = { kind };
      syncState.writeOutbox(dataPath(), outbox);
    }
  });
}

// The edit of `pageId` is no longer waiting (uploaded): its resolutions go
function forgetResolution(outbox, pageId) {
  delete outbox.resolved[String(pageId)];
}

// ---------------------------------------------------------------------------
// Finding the local edits
// ---------------------------------------------------------------------------

const list = values => values.map(localWiki.sqlString).join(', ');

// Whether the actor `a` (with its user `u`, if any) is the user's, here.
// user_token is BINARY(32), padded with zero bytes.
function localActor(a, u) {
  return `((${a}.actor_user IS NOT NULL AND COALESCE(TRIM(TRAILING X'00' FROM ${u}.user_token), X'') <> ${localWiki.sqlString(SYSTEM_USER_TOKEN)}) ` +
    `OR ${a}.actor_name IN (${list(LOCAL_ADDRESSES)})) AND ${a}.actor_name NOT IN (${list(SYSTEM_USERS)})`;
}

// The SHA-1 of revision `r` as exports give it: its main slot's (the
// revision's own, for a revision of one slot; MediaWiki 1.46 keeps no
// rev_sha1)
function sha1Of(r) {
  return '(SELECT ct.content_sha1 FROM /*_*/slots s JOIN /*_*/slot_roles sr ON sr.role_id = s.slot_role_id ' +
    `JOIN /*_*/content ct ON ct.content_id = s.slot_content_id WHERE s.slot_revision_id = ${r}.rev_id AND sr.role_name = ${localWiki.sqlString('main')})`;
}

// The columns of a revision `r` made here (rows of the kind `kind`): its page,
// its summary, and the revision before it: its time, SHA-1, and whether it
// was made here too. Texts as HEX(): sql.php cannot print text that is not
// valid UTF-8 as JSON.
function localRows(kind) {
  return `SELECT '${kind}' AS kind, r.rev_id, r.rev_parent_id, r.rev_timestamp, ${sha1Of('r')} AS sha1, p.page_id, p.page_namespace, ` +
    'HEX(p.page_title) AS title, p.page_latest, HEX(c.comment_text) AS summary, pr.rev_timestamp AS parent_timestamp, ' +
    `${sha1Of('pr')} AS parent_sha1, CASE WHEN pa.actor_id IS NOT NULL AND ${localActor('pa', 'pu')} THEN 1 ELSE 0 END AS parent_local, 1 AS is_local ` +
    'FROM /*_*/actor a JOIN /*_*/revision r ON r.rev_actor = a.actor_id LEFT JOIN /*_*/user u ON u.user_id = a.actor_user ' +
    `JOIN /*_*/page p ON p.page_id = r.rev_page${kind === 'top' ? ' AND p.page_latest = r.rev_id' : ''} ` +
    'LEFT JOIN /*_*/comment c ON c.comment_id = r.rev_comment_id LEFT JOIN /*_*/revision pr ON pr.rev_id = r.rev_parent_id ' +
    'LEFT JOIN /*_*/actor pa ON pa.actor_id = pr.rev_actor LEFT JOIN /*_*/user pu ON pu.user_id = pa.actor_user ' +
    `WHERE ${localActor('a', 'u')}`;
}

const ids = values => values.map(Number).filter(Number.isInteger);

// The first statement of a scan: every page whose current revision was made
// here ('top' rows), but those uploaded as they are (`anchored`: their local
// revisions); and the current revision of the pages in `pageIds`, those with
// edits recorded ('page' rows). Only what the scan needs: the result must not
// grow with every edit ever made.
function scanStatement(pageIds, anchored = []) {
  const skip = ids(anchored);
  const tops = `${localRows('top')}${skip.length ? ` AND r.rev_id NOT IN (${skip.join(', ')})` : ''}`;
  const pages = ids(pageIds);
  const recorded = pages.length === 0 ? '' :
    ` UNION ALL SELECT 'page', r.rev_id, r.rev_parent_id, r.rev_timestamp, ${sha1Of('r')}, p.page_id, p.page_namespace, HEX(p.page_title), ` +
    `p.page_latest, NULL, NULL, NULL, NULL, CASE WHEN ${localActor('a', 'u')} THEN 1 ELSE 0 END ` +
    'FROM /*_*/page p JOIN /*_*/revision r ON r.rev_id = p.page_latest JOIN /*_*/actor a ON a.actor_id = r.rev_actor ' +
    `LEFT JOIN /*_*/user u ON u.user_id = a.actor_user WHERE p.page_id IN (${pages.join(', ')})`;
  return `${tops}${recorded};`;
}

// The second statement, where it is needed: the revisions made here of each
// page of `pages` ([[pageId, fromRevId]]) from the given revision on ('chain'
// rows), to walk an edit back to its base. Local revision ids only grow, so
// none before the page's last upload is needed.
function chainStatement(pages) {
  const conditions = pages.map(([pageId, from]) => `(r.rev_page = ${Number(pageId)} AND r.rev_id >= ${Number(from) || 0})`);
  return `${localRows('chain')} AND (${conditions.join(' OR ')});`;
}

// Whether `revision` (a row) is the revision `record` (of sync-pages.json)
// names: by its time, and its SHA-1, which the record must have
function isRecorded(timestamp, sha1, record) {
  return Boolean(record && record.sha1 && localWiki.isoTimestamp(timestamp) === record.timestamp && sha1 === record.sha1);
}

// The base of the local revision `top`: { base, baseUnknown }, or
// { needsChain: true } when a local revision before it is not in `chain` (the
// 'chain' rows, by id). `anchor`: the page's last upload; `record`: what
// sync-pages.json records for the page. `strict`: the record must have a
// SHA-1, and it must match (for an edit whose base was unknown). `copy`: the
// page's copy of a site's revision put on top here to resolve a conflict
// (siteCopies; see bringSiteRevisionUp), which stands for that revision of
// the site, as an anchor does, but only while the record of this title names
// that revision, by its time and its SHA-1 both: the copy is the page's, and
// a page moved here since (another title, no record or another one) is not
// the site's page of the copy. Otherwise the base is not known.
// baseLocalRev: the local revision the base is (the anchor's, or the nearest
// one not made here, also when it is not known to be the site's), which the
// edit is shown against; null for a new page.
function findBase(top, chain, anchor, record, { strict = false, copy = null } = {}) {
  let revision = top;
  // Each local revision at most once, so a loop in the data cannot hang it
  for (let step = 0; step <= chain.size; step++) {
    const parentId = Number(revision.rev_parent_id);
    if (anchor && parentId === anchor.localRev) {
      return { base: { rev: anchor.siteRev, timestamp: anchor.siteTimestamp }, baseUnknown: false, baseLocalRev: parentId };
    }
    if (copy && parentId === copy.localRev) {
      const named = Boolean(record) && record.rev === copy.siteRev && record.timestamp === copy.siteTimestamp &&
        Boolean(record.sha1) && record.sha1 === copy.sha1;
      if (!named) {
        return { base: null, baseUnknown: true, baseLocalRev: parentId };
      }
      return { base: { rev: copy.siteRev, timestamp: copy.siteTimestamp }, baseUnknown: false, baseLocalRev: parentId };
    }
    if (!parentId) {
      // Made here: a new page
      return { base: null, baseUnknown: false, baseLocalRev: null };
    }
    const recorded = isRecorded(revision.parent_timestamp, revision.parent_sha1, record);
    if (Number(revision.parent_local) === 1 && !recorded) {
      const parent = chain.get(parentId);
      if (!parent) {
        return { needsChain: true };
      }
      revision = parent;
      continue;
    }
    // The nearest revision not made here, which came from the site
    const matches = record && localWiki.isoTimestamp(revision.parent_timestamp) === record.timestamp &&
      (record.sha1 ? revision.parent_sha1 === record.sha1 : !strict);
    if (matches) {
      return { base: { rev: record.rev, timestamp: record.timestamp }, baseUnknown: false, baseLocalRev: parentId };
    }
    return { base: null, baseUnknown: true, baseLocalRev: parentId };
  }
  return { base: null, baseUnknown: true, baseLocalRev: null };
}

// Whether the local revision `revId` is `top` or before it, through local
// revisions of `chain`
function reaches(top, chain, revId) {
  let revision = top;
  for (let step = 0; revision && step <= chain.size; step++) {
    if (Number(revision.rev_id) === revId) {
      return true;
    }
    revision = chain.get(Number(revision.rev_parent_id));
  }
  return false;
}

function markConflict(entry, reason) {
  if (entry.status !== 'conflict') {
    entry.status = 'conflict';
    entry.conflict = reason;
  }
}

// Whether `entry` must be kept when its page is gone: it holds what cannot be
// found again (a base, or a conflict to resolve). Only a page made here,
// still pending, goes with its page.
function worthKeeping(entry) {
  return Boolean(entry.base) || entry.status === 'conflict';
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
  const known = syncState.readPages(folder);

  // An upload keeps its anchor before the page's record: should the app have
  // stopped between the two, the record is brought up to the anchor
  for (const [title, anchor] of Object.entries(outbox.anchors)) {
    const record = known[title];
    if (!record || (record.timestamp || '') < (anchor.siteTimestamp || '')) {
      known[title] = { rev: anchor.siteRev, timestamp: anchor.siteTimestamp };
      syncState.setPageRevision(folder, title, anchor.siteRev, anchor.siteTimestamp);
    }
  }

  const recorded = Object.values(outbox.entries);
  const { dismissed, merged } = outbox;
  // Given up on, and uploaded into a merge on the site, by page: { pageId: [localRev] }
  const givenUp = pageId => dismissed[String(Number(pageId))] || [];
  // The page's copy of a site's revision, put on top to resolve a conflict
  const copyOf = pageId => outbox.siteCopies[String(Number(pageId))] || null;
  const mergedUp = pageId => merged[String(Number(pageId))] || [];
  // Neither those uploaded as they are, nor those the user gave up on, nor
  // those the site took into a merge
  const skippedRevs = [...Object.values(outbox.anchors).map(anchor => anchor.localRev), ...Object.values(dismissed).flat(), ...Object.values(merged).flat()];
  const pageIds = [...recorded.map(entry => entry.pageId), ...Object.keys(dismissed).map(Number), ...Object.keys(merged).map(Number)];
  const rows = localWiki.parseRows(await localWiki.runSql([SCAN_MARKER, scanStatement([...new Set(pageIds)], skippedRevs)]));
  const tops = rows.filter(row => row.kind === 'top');
  const pages = new Map(rows.filter(row => row.kind === 'page').map(row => [Number(row.page_id), row]));
  if (tops.length === 0 && recorded.length === 0) {
    forgetDismissed(outbox, pages, known, null);
    if (JSON.stringify(outbox) !== before) {
      syncState.writeOutbox(folder, outbox);
    }
    return;
  }
  const names = await localWiki.namespaceNames();
  const titleOf = row => {
    const name = names[Number(row.page_namespace)];
    const title = localWiki.fromHex(row.title).replace(/_/g, ' ');
    return name ? `${name}:${title}` : title;
  };

  // The local edits: pages whose current revision was made here, and not
  // uploaded as it is, nor the revision of the site the record names
  const edits = [];
  for (const top of tops) {
    const title = titleOf(top);
    const anchor = outbox.anchors[title];
    if ((anchor && anchor.localRev === Number(top.rev_id)) || givenUp(top.page_id).includes(Number(top.rev_id)) ||
      mergedUp(top.page_id).includes(Number(top.rev_id)) ||
      isRecorded(top.rev_timestamp, top.sha1, known[title])) {
      continue;
    }
    edits.push({ top, title, anchor, record: known[title], entry: outbox.entries[title] });
  }

  // What each needs walked back: a new edit to its base; an edit whose base
  // was never known, once more (strictly); an edit whose page went, to see
  // whether its revision is back
  const walk = edit => {
    const { entry, top } = edit;
    if (!entry) {
      return { kind: 'new' };
    }
    if (entry.pageId !== Number(top.page_id)) {
      return worthKeeping(entry) ? { kind: 'replaced' } : { kind: 'new' };
    }
    if (entry.pageState) {
      return { kind: 'back', from: entry.localRev };
    }
    if (entry.baseUnknown && !entry.base && entry.conflict === 'baseUnknown') {
      return { kind: 'repair' };
    }
    // A conflict the user may have resolved in the local edit page: a new
    // local revision, while the page's record names a revision of the site
    // other than the edit's base (an import since). Whether it was made on
    // that revision is seen below (strictly).
    if (resolvable(entry) && Number(top.rev_id) !== entry.localRev && edit.record && edit.record.sha1 &&
      (!entry.base || edit.record.rev !== entry.base.rev)) {
      return { kind: 'resolve' };
    }
    // Recorded before the local revision of the base was kept: found once
    // (only to show the edit against it; the base itself is not read again)
    if (entry.baseLocalRev === undefined) {
      return { kind: 'fill' };
    }
    return { kind: 'same' };
  };
  for (const edit of edits) {
    edit.walk = walk(edit);
  }
  const fromOf = edit => (edit.walk.kind === 'back' ? edit.walk.from : edit.anchor && edit.walk.kind !== 'resolve' ? edit.anchor.localRev : 0);
  const needed = edits.filter(edit => edit.walk.kind === 'back' ||
    (['new', 'repair', 'fill', 'resolve'].includes(edit.walk.kind) &&
      findBase(edit.top, new Map(), edit.walk.kind === 'resolve' ? null : edit.anchor, edit.record,
        { strict: ['repair', 'resolve'].includes(edit.walk.kind), copy: copyOf(edit.top.page_id) }).needsChain));
  const chain = new Map();
  if (needed.length > 0) {
    const more = localWiki.parseRows(await localWiki.runSql([CHAIN_MARKER, chainStatement(needed.map(edit => [edit.top.page_id, fromOf(edit)]))]));
    for (const row of more) {
      chain.set(Number(row.rev_id), row);
    }
  }

  const now = new Date().toISOString();
  const seen = new Set();
  for (const edit of edits) {
    const { top, title, anchor, record } = edit;
    let entry = edit.entry;
    const localRev = Number(top.rev_id);
    const latest = {
      ns: Number(top.page_namespace),
      localRev,
      localTimestamp: localWiki.isoTimestamp(top.rev_timestamp),
      summary: localWiki.fromHex(top.summary) || ''
    };
    seen.add(title);
    // A new edit of this page, on the base `found` (findBase)
    const newEntry = found => {
      const baseUnknown = !found.base && found.baseUnknown !== false;
      return {
        title,
        pageId: Number(top.page_id),
        ...latest,
        base: found.base || null,
        baseUnknown,
        baseLocalRev: found.baseLocalRev === undefined ? null : found.baseLocalRev,
        status: baseUnknown ? 'conflict' : 'pending',
        conflict: baseUnknown ? 'baseUnknown' : null,
        pageState: null,
        // Made on an edit the user gave up on, of this page: its changes go
        // up with this one
        includesDiscarded: givenUp(top.page_id).some(rev => reaches(top, chain, rev)),
        // Made on an edit the site took into a merge, before the page was
        // imported again: the changes of that edit are on the site already
        afterMerge: mergedUp(top.page_id).some(rev => reaches(top, chain, rev)),
        // An earlier revision of this edit was sent, and no answer came:
        // the site may have it already (set by upload)
        sentUnconfirmed: false,
        lastError: null,
        firstSeen: now
      };
    };
    switch (edit.walk.kind) {
      case 'replaced':
        // Another page has the title (a redirect left by a move, say): the
        // edit is kept, on its base, and this page is not taken for it
        entry.pageState = 'pageReplaced';
        continue;
      case 'back':
        if (reaches(top, chain, entry.localRev)) {
          entry.pageState = null;
          Object.assign(entry, latest);
        } else {
          entry.pageState = 'pageReplaced';
          continue;
        }
        break;
      case 'repair': {
        Object.assign(entry, latest);
        const found = findBase(top, chain, anchor, record, { strict: true, copy: copyOf(top.page_id) });
        if (found.base) {
          Object.assign(entry, { base: found.base, baseUnknown: false, status: 'pending', conflict: null });
        }
        if (found.baseLocalRev !== undefined) {
          entry.baseLocalRev = found.baseLocalRev;
        }
        break;
      }
      case 'fill': {
        Object.assign(entry, latest);
        const found = findBase(top, chain, anchor, record, { copy: copyOf(top.page_id) });
        // Only where it is the base fixed for the edit
        const same = entry.base ? Boolean(found.base) && found.base.rev === entry.base.rev : !found.base;
        entry.baseLocalRev = same && found.baseLocalRev !== undefined ? found.baseLocalRev : null;
        break;
      }
      case 'resolve': {
        // The rule that closes a conflict (resolved in the local edit page):
        // the new local revision's nearest revision not made here is the one
        // the record names now, by its time and its SHA-1 both. Then it is a
        // new edit, pending on that revision of the site, and the conflict is
        // closed. Otherwise (edited again without the import, say) the
        // conflict stays, with the newest text. The revision may also be the
        // page's copy of the site's revision (siteCopies), put on top for the
        // resolution when the import went under the edit: then it must stand
        // for the revision the record names, by its time and SHA-1 both.
        // A revision whose text is the site's revision's, or its own
        // parent's (a null revision the user made: a protection, a move away
        // and back), resolves nothing, whatever the record is now: the edit
        // stays as it was, with its own text.
        const found = findBase(top, chain, null, record, { strict: true, copy: copyOf(top.page_id) });
        if (top.sha1 === record.sha1 || (top.parent_sha1 && top.sha1 === top.parent_sha1)) {
          break;
        }
        if (found.base && found.base.rev === record.rev) {
          entry = newEntry(found);
          outbox.entries[title] = entry;
        } else {
          Object.assign(entry, latest);
        }
        break;
      }
      case 'same':
        // Edited again: the newest text goes up, on the base of the first edit
        Object.assign(entry, latest);
        break;
      default:
        entry = newEntry(findBase(top, chain, anchor, record, { copy: copyOf(top.page_id) }));
        outbox.entries[title] = entry;
    }
    // An import since brought another revision of the site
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
    if (page && titleOf(page) === title && anchor && anchor.localRev === Number(page.rev_id)) {
      // Uploaded
      delete outbox.entries[title];
      continue;
    }
    if (!page || titleOf(page) !== title) {
      // Deleted here, or moved away
      if (worthKeeping(entry)) {
        entry.pageState = 'pageGone';
      } else {
        delete outbox.entries[title];
      }
      continue;
    }
    // Its page is back under the title (or never left), and an imported
    // revision, newer than the edit, is current: the edit stays in the page's
    // history (localRev)
    entry.pageState = null;
    markConflict(entry, 'newerImported');
  }

  // Whether the page shows the site's text for now (its copy is on top),
  // while the edit waits to be resolved
  for (const entry of Object.values(outbox.entries)) {
    const page = pages.get(entry.pageId);
    const copy = copyOf(entry.pageId);
    entry.showsSiteCopy = Boolean(page && copy && entry.status === 'conflict' && Number(page.rev_id) === copy.localRev);
  }

  forgetDismissed(outbox, pages, known, titleOf);
  // A resolution's kind goes once its page has no edit waiting, nor one
  // given up on (see recordResolution)
  const waiting = new Set(Object.values(outbox.entries).map(entry => String(entry.pageId)));
  for (const key of Object.keys(outbox.resolved)) {
    if (!waiting.has(key) && !outbox.dismissed[key]) {
      delete outbox.resolved[key];
    }
  }
  if (JSON.stringify(outbox) !== before) {
    syncState.writeOutbox(folder, outbox);
  }
}

// The local revisions the user gave up on are kept out of every scan, by
// their page, whatever its title and also while it is gone (it could be
// undeleted, or moved back): any of them could be its current revision
// again. They are forgotten once a revision not made here is the page's
// current one (an import, say), which none of them can be again without a
// newer local edit.
// The same goes for edits the site took into a merge (merged): kept out until
// the page is imported again from the site.
function forgetDismissed(outbox, pages, known, titleOf) {
  for (const kept of [outbox.dismissed, outbox.merged]) {
    for (const pageId of Object.keys(kept)) {
      const page = pages.get(Number(pageId));
      if (!page) {
        continue;
      }
      const imported = Number(page.is_local) !== 1 ||
        (titleOf !== null && isRecorded(page.rev_timestamp, page.sha1, known[titleOf(page)]));
      if (imported) {
        delete kept[pageId];
      }
    }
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

// A revision of the site: { revid, parentid, timestamp, sha1 } (sha1:
// hexadecimal, of its text), or null when there is none. `which`: { revid }
// or { title } (the page's current revision).
async function siteRevision(which) {
  const answer = await account.apiGet({
    action: 'query', prop: 'revisions', rvprop: 'ids|timestamp|sha1',
    ...(which.revid ? { revids: String(which.revid) } : { titles: which.title })
  });
  const page = answer.query && answer.query.pages && answer.query.pages[0];
  if (!page || page.missing || page.invalid || !page.revisions || page.revisions.length === 0) {
    return null;
  }
  const [revision] = page.revisions;
  return { revid: revision.revid, parentid: revision.parentid || 0, timestamp: revision.timestamp, sha1: revision.sha1 || null };
}

async function csrfToken() {
  const answer = await account.apiGet({ action: 'query', meta: 'tokens', type: 'csrf' });
  return answer.query.tokens.csrftoken;
}

// An error that every following edit would get too (the batch stops)
function stopsBatch(error) {
  if (error && error.cause && error.savedUnverified) {
    return stopsBatch(error.cause);
  }
  return error instanceof remote.SiteUnreachableError || error instanceof remote.AuthError ||
    (error instanceof remote.ApiError && (STOP_ERRORS.includes(error.code) || /^internal_api_error/.test(error.code || '') ||
      (error.status !== null && error.status >= 500)));
}

// An error of the edit request after which the site may have saved the edit
// all the same: no answer, or a server error
function maybeSaved(error) {
  return error instanceof remote.SiteUnreachableError ||
    (error instanceof remote.ApiError && (/^internal_api_error/.test(error.code || '') || (error.status !== null && error.status >= 500)));
}

// What went wrong, as the user is told it
function describeError(error) {
  if (error instanceof remote.AuthError || (error instanceof remote.ApiError && error.code === 'assertuserfailed')) {
    return `האתר לא קיבל את ההתחברות: ${error.message}`;
  }
  return error.message;
}

const sha1Hex = text => crypto.createHash('sha1').update(text, 'utf8').digest('hex');

// Upload the edit `entry` (uploadable). `session.token` holds the edit token
// of the batch. Resolves with the result of the title; throws what keeps it
// pending (see upload()). An error after which the site may have saved it
// carries maybeSaved.
//
// Sent at once, on its base (baserevid), and the site decides (the owner's
// decision, 7 December 2026). In MediaWiki 1.46.2 (read in its source, not
// tried on the site): EditPage saves it as it is when the page is still at the
// base; merges it into the page (TextContentHandler::merge3, an external
// diff3, $wgDiff3) when the page changed since and the changes neither overlap
// nor touch; and answers editconflict when they do, or when the site has no
// diff3. nocreate on a page deleted on the site is missingtitle (ApiEditPage),
// createonly on a page the site has, articleexists. Not basetimestamp: with
// it, MediaWiki takes a change by the same account since for no conflict
// (userWasLastToEdit), and the edit would overwrite it. Nor starttimestamp:
// ApiEditPage's own (the time the request came) covers most deletions during
// the request (AccidentalRecreationConstraint), and the check below the rest.
//
// The answer alone is not trusted for an anchor. Its oldrevid is the page's
// revision as ApiEditPage loaded it before the save (getRevIdFetched, maybe
// from a replica), while the save reloads the page from the primary database:
// an edit saved by someone else between the two is merged into, and the
// answer still names the base. So the site's revision is asked for (one
// query), and the edit is anchored to it only when it was made on the base
// (parentid) and has the local text (sha1); see settle().
async function uploadEntry(entry, session) {
  const { title } = entry;
  const { text } = await localWiki.revisionText(entry.localRev);
  const params = { action: 'edit', title, text, summary: entry.summary || '', assert: 'user' };
  if (entry.base) {
    Object.assign(params, { baserevid: String(entry.base.rev), nocreate: '1' });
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
      if (error instanceof remote.ApiError && error.code === 'invalidtitle') {
        throw new Error(`האתר לא קיבל את שם הדף ${title}: ${error.message}`);
      }
      if (maybeSaved(error)) {
        error.maybeSaved = true;
      }
      throw error;
    }
  }
  const edit = answer.edit || {};
  if (edit.result !== 'Success') {
    // Stopped by an extension of the site (a captcha, an edit filter)
    throw new Error(`האתר לא שמר את העריכה (${edit.result || 'אין תשובה'}). כדאי לבדוק את הדף באתר`);
  }
  if (!edit.nochange && (!Number.isInteger(edit.newrevid) || typeof edit.newtimestamp !== 'string' || !edit.newtimestamp)) {
    const error = new Error('האתר ענה שהעריכה נשמרה, אבל לא מסר את הגרסה החדשה. יש לבדוק את הדף באתר לפני שמנסים שוב');
    error.maybeSaved = true;
    throw error;
  }
  // nochange: no new revision. The text the site would have saved (the edit,
  // or its merge) is the page's current text (TextContentHandler::merge3
  // gives the current text when it equals the edit's): which revision that is
  // the answer does not say, and the page's current one is asked for. Else
  // the revision the answer names.
  let revision;
  try {
    revision = await siteRevision(edit.nochange ? { title } : { revid: edit.newrevid });
  } catch (error) {
    if (edit.nochange) {
      error.maybeSaved = true;
      throw error;
    }
    // Saved, but not known what: kept pending, and sent again. On its old
    // base, with its text already on the site, that is a null edit (or one
    // that merges into what is there), and then it is checked.
    const unverified = new Error(`העריכה נשמרה באתר (גרסה ${edit.newrevid}), אבל לא הצלחתי לבדוק מה נשמר: ${describeError(error)}. ניסיון נוסף יבדוק אותה, בלי ליצור גרסה נוספת`);
    unverified.cause = error;
    unverified.savedUnverified = true;
    unverified.maybeSaved = true;
    throw unverified;
  }
  return settle(entry, text, revision, edit);
}

// What the upload of `entry` (local text `text`) became on the site:
// `revision` (see siteRevision; null when the page is gone) for the answer
// `edit`. An anchor only when the revision has the local text, was made on
// the base (a new page: on nothing) and, for a saved one, the answer agrees
// on whether a page was created; otherwise a merged upload.
function settle(entry, text, revision, edit) {
  const base = entry.base ? entry.base.rev : 0;
  const createdAsAsked = edit.nochange || Boolean(edit.new) === !entry.base;
  // A null edit: the site's page had the local text already; its current
  // revision (whichever it is now) is the edit's if it still has that text.
  // A saved edit: its revision must be made on the base, and be the text
  const madeOnBase = edit.nochange || revision && revision.parentid === base;
  if (revision && madeOnBase && revision.sha1 === sha1Hex(text) && createdAsAsked) {
    return uploaded(entry, { siteRev: revision.revid, siteTimestamp: revision.timestamp, record: revision.revid !== base, nochange: Boolean(edit.nochange) });
  }
  // Another revision between the base and the one saved: someone else's
  // change, unless an earlier send of this edit (whose answer did not come)
  // or an earlier merged upload made it
  const between = revision && !edit.nochange ? revision.parentid !== base : false;
  const otherChange = between && !entry.sentUnconfirmed && !entry.afterMerge;
  return mergedUpload(entry, {
    siteRev: revision ? revision.revid : null,
    nochange: Boolean(edit.nochange),
    otherChange,
    warning: createdAsAsked ? null : (edit.new
      ? 'האתר יצר את הדף מחדש (כנראה נמחק בזמן ההעלאה). כדאי לבדוק את הדף באתר'
      : 'האתר לא יצר דף חדש, כמו שהתבקש. כדאי לבדוק את הדף באתר')
  });
}

// The edit is the site's revision `siteRev` now, text and all: remembered as
// an anchor, the base of the next local edit. The anchor first, whatever
// became of the entry meanwhile: once it is kept, the edit is not pending.
// (Should the app stop before it is kept, the edit is still pending on a base
// the site has moved on from: the site finds the text there already, nochange,
// never a second revision. Should it stop after, the next scan brings the
// record up to the anchor.)
function uploaded(entry, { siteRev, siteTimestamp, record, nochange }) {
  const { title } = entry;
  const outbox = syncState.readOutbox(dataPath());
  delete outbox.entries[title];
  forgetResolution(outbox, entry.pageId);
  outbox.anchors[title] = { localRev: entry.localRev, siteRev, siteTimestamp };
  syncState.writeOutbox(dataPath(), outbox);
  if (record) {
    syncState.setPageRevision(dataPath(), title, siteRev, siteTimestamp);
  }
  return { title, result: 'uploaded', siteRev, nochange };
}

// The site took the edit, but its page is not the local text (a merge), or
// not as asked: no anchor. The local revision is kept out of the list
// (merged) until the page's current revision here is not a local one, and
// the page is to be imported again from the site (refreshes: pending; gone,
// when the site has no such page any more).
function mergedUpload(entry, { siteRev, nochange = false, otherChange = false, warning = null }) {
  const { title } = entry;
  const outbox = syncState.readOutbox(dataPath());
  delete outbox.entries[title];
  forgetResolution(outbox, entry.pageId);
  const key = String(entry.pageId);
  outbox.merged[key] = [...new Set([...(outbox.merged[key] || []), entry.localRev])];
  outbox.refreshes[title] = {
    title,
    pageId: entry.pageId,
    localRev: entry.localRev,
    siteRev,
    otherChange,
    warning,
    status: siteRev === null ? 'deleted' : 'pending',
    error: null,
    importedLocalRev: null,
    at: new Date().toISOString()
  };
  syncState.writeOutbox(dataPath(), outbox);
  return { title, result: 'uploaded', merged: true, siteRev, nochange, otherChange, ...(warning ? { warning } : {}) };
}

// Upload the pending edits of `items`, as the user asked: titles, or
// { title, localRev }, the local revision the user chose (the list shows):
// should the page have been edited again since, that title is not sent. Rejects
// (Hebrew) when nothing can be uploaded now; otherwise resolves with a result
// for each title: { title, result, message } where result is
//   'uploaded'  sent (siteRev: the site's revision now; nochange: the site
//               already had the text). merged: what the site has is not the
//               local text (otherChange: a revision of someone else's came
//               between, as far as can be told; warning: the site did not do
//               as asked), and the page is then imported again from the site:
//               refreshed, or refreshError, why it was not (refreshStatus:
//               see refreshPages)
//   'conflict'  not sent: the edit must be resolved first (reason); or the
//               site found that its changes overlap a change made there since
//   'refused'   not sent: not allowed (the experiments page only, for now)
//   'changed'   not sent: the edit is no longer at the revision chosen; it
//               stays pending, to be looked at again
//   'failed'    not sent, or not known to be saved: the site refused it
//               (protected page, edit filter, ...) or it could not be read
//               here; it stays pending, with the reason (lastError)
//   'notTried'  not sent: an earlier title stopped the batch (the site could
//               not be reached, refused the account, is read-only, ...)
// `onProgress(result)` is told as it goes: { title, result: 'sending' } before
// an edit is sent, and each title's result; for the merged ones, again with
// refreshing: true while their pages are imported again, and once that ended.
// The pages the site merged edits into are imported again after the batch,
// all at once (an import stops the background work, and scans), not between
// edits, and outside the queue of scans and uploads (an import scans). That
// import never fails the upload: its failure is told with the results, and
// kept (refreshes) for another try.
async function upload(items, { onProgress = () => {} } = {}) {
  const results = await uploadBatch(items, onProgress);
  const merged = results.filter(result => result.result === 'uploaded' && result.merged && result.siteRev !== null);
  for (const result of results.filter(candidate => candidate.merged && candidate.siteRev === null)) {
    Object.assign(result, { refreshed: false, refreshStatus: 'deleted', refreshError: REFRESH_STATUS.deleted });
  }
  if (merged.length === 0) {
    return results;
  }
  for (const result of merged) {
    tell(onProgress, { ...result, refreshing: true });
  }
  let outcomes;
  try {
    outcomes = await refreshPages(merged.map(result => result.title), {
      onProgress: note => {
        for (const result of merged) {
          tell(onProgress, { ...result, refreshing: true, refreshNote: note });
        }
      }
    });
  } catch (error) {
    outcomes = merged.map(result => ({ title: result.title, status: 'pending', error: error.message }));
  }
  for (const result of merged) {
    const outcome = outcomes.find(candidate => candidate.title === result.title) || { status: 'pending', error: 'הדף לא יובא' };
    Object.assign(result, outcome.status === 'done'
      ? { refreshed: true, refreshStatus: 'done' }
      : { refreshed: false, refreshStatus: outcome.status, refreshError: outcome.error || REFRESH_STATUS[outcome.status] });
    tell(onProgress, result);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Importing pages again after a merged upload (refreshes)
// ---------------------------------------------------------------------------

// What a re-import that did not leave the site's revision current says
const REFRESH_STATUS = {
  deleted: 'הדף נמחק מהאתר, ולכן אין גרסה לייבא',
  underLocal: 'הגרסה מהאתר יובאה, אבל העריכה המקומית מאוחרת ממנה לפי השעון, והיא שמוצגת בוויקי המקומי'
};

// packages.js gives the import (setRefresher): it requires this module, not
// the other way round.
let refresher = null;

function setRefresher(refresh) {
  refresher = refresh;
}

let refreshQueue = Promise.resolve();
let refreshRunning = 0;
let refreshNote = null;

// 36-based SHA-1 of exports and of the record, as hexadecimal
function base36ToHex(value) {
  let number = 0n;
  for (const digit of String(value).toLowerCase()) {
    number = number * 36n + BigInt(parseInt(digit, 36));
  }
  return number.toString(16).padStart(40, '0');
}

// Import again from the site the pages of `titles` whose merged upload waits
// for it (refreshes, status 'pending'; others are skipped), one run at a time.
// Resolves with { title, status, error } for each: status
//   'done'        the site's revision is the page's current one here; the
//                 screen can show it against what was sent (importedLocalRev)
//   'underLocal'  imported, but the local revision is newer by its time, and
//                 stays current (a clock ahead): the page shows the local text
//   'deleted'     the site has no such page now; nothing to import
//   'pending'     not imported (error: why); to be tried again
// Rejects (Hebrew) only when no import is possible now (dev mode, ...).
function refreshPages(titles, { onProgress = () => {} } = {}) {
  const run = refreshQueue.then(async () => {
    refreshRunning += 1;
    events.emit('change');
    try {
      return await runRefresh(titles, note => {
        refreshNote = note;
        events.emit('change');
        onProgress(note);
      });
    } finally {
      refreshRunning -= 1;
      refreshNote = null;
      events.emit('change');
    }
  });
  refreshQueue = run.catch(() => {});
  return run;
}

async function runRefresh(titles, onProgress) {
  const wanted = (Array.isArray(titles) ? titles : [titles]).filter(title => typeof title === 'string');
  const records = syncState.readOutbox(dataPath()).refreshes;
  const items = wanted.filter(title => records[title] && records[title].status === 'pending')
    .map(title => ({ title, minRev: records[title].siteRev }));
  if (items.length === 0) {
    return [];
  }
  if (!refresher) {
    throw new Error('ייבוא מהאתר אינו זמין');
  }
  const imported = await refresher(items, { onProgress });
  const outcomes = [];
  for (const result of imported) {
    let outcome;
    if (result.refreshed) {
      outcome = await importedOutcome(result);
    } else if (result.missing) {
      outcome = { status: 'deleted', error: REFRESH_STATUS.deleted };
    } else {
      outcome = { status: 'pending', error: result.error };
    }
    outcomes.push({ title: result.title, ...outcome });
  }
  const outbox = syncState.readOutbox(dataPath());
  for (const outcome of outcomes) {
    const record = outbox.refreshes[outcome.title];
    if (record && record.status === 'pending') {
      Object.assign(record, { status: outcome.status, error: outcome.error || null, importedLocalRev: outcome.importedLocalRev || null });
    }
  }
  syncState.writeOutbox(dataPath(), outbox);
  return outcomes.map(({ title, status, error }) => ({ title, status, error: error || null }));
}

// Whether the revision `result.revision` the import brought is the page's
// current one here (by its time, and its SHA-1 where the export gave it)
async function importedOutcome(result) {
  const { revision } = result;
  let top = null;
  try {
    const { query } = await localWiki.api({ action: 'query', prop: 'revisions', titles: result.title, rvprop: 'ids|timestamp|sha1' });
    const page = query && query.pages && query.pages[0];
    top = page && page.revisions && page.revisions[0];
  } catch (error) {
    return { status: 'pending', error: `הדף יובא, אבל לא הצלחתי לבדוק אותו בוויקי המקומי: ${error.message}` };
  }
  const same = top && top.timestamp === revision.timestamp &&
    (!revision.sha1 || !top.sha1 || base36ToHex(revision.sha1) === top.sha1);
  return same ? { status: 'done', importedLocalRev: top.revid } : { status: 'underLocal', error: REFRESH_STATUS.underLocal };
}

// Try again the re-imports that wait (as the screen opens, and once after the
// servers start): never in a loop
function retryRefreshes() {
  const records = Object.values(syncState.readOutbox(dataPath()).refreshes);
  const pending = records.filter(record => record.status === 'pending').map(record => record.title);
  return pending.length > 0 ? refreshPages(pending) : Promise.resolve([]);
}

// What the screen shows of a merged upload whose page was imported again:
// the site's revision (now a revision here) against the local one sent.
// { kind: 'diff', html } (no rows: the same text). Rejects (Hebrew) otherwise.
async function describeRefresh(title) {
  const record = typeof title === 'string' ? syncState.readOutbox(dataPath()).refreshes[title] : null;
  if (!record || record.status !== 'done' || !record.importedLocalRev) {
    throw new Error('אין לדף הזה גרסה מהאתר להשוות אליה');
  }
  return { kind: 'diff', html: await localWiki.compare(record.localRev, record.importedLocalRev) };
}

// Take a merged upload off the screen's list, as the user asked (not while
// its page waits to be imported again)
function dismissRefresh(title) {
  const outbox = syncState.readOutbox(dataPath());
  const record = typeof title === 'string' ? outbox.refreshes[title] : null;
  if (!record || record.status === 'pending') {
    throw new Error('אי אפשר להסיר את הדף הזה מהרשימה');
  }
  delete outbox.refreshes[title];
  syncState.writeOutbox(dataPath(), outbox);
  events.emit('change');
  return true;
}

// The conflict of `title` resolved in the local wiki's own edit page (decided
// by the planner on the owner's behalf, 8 December 2026). This prepares it:
// the page's current revision of the site is brought here first (the site is
// asked which it is; imported unless the record names it already), and must
// be the page's current revision here. Resolves with what the edit page is
// to be opened with:
//   { title, text, summary, editRevId, againstCurrent }
// editRevId: the local revision the edit was made on (baseLocalRev), so that
// MediaWiki merges the edit into the site's revision, or shows its conflict
// screen; also for an edit whose base was not known (baseUnknown: which
// revision of the site that local revision is). Where no such revision is
// known, the current one, and againstCurrent: the form shows what saving
// would change in the site's text. Saved, the new local revision is made on
// the site's revision; the scan then takes it for a new edit on that base
// (see runScan, 'resolve' and 'repair').
// Or, where the site's revision shows nothing to resolve (settleHere):
//   { title, settled: 'uploaded' | 'pending', message }
// Rejects (Hebrew) when the conflict cannot be resolved so now.
function prepareResolution(title, { onProgress = () => {} } = {}) {
  const run = refreshQueue.then(async () => {
    refreshRunning += 1;
    events.emit('change');
    try {
      return await runPrepare(title, note => {
        refreshNote = note;
        events.emit('change');
        onProgress(note);
      });
    } finally {
      refreshRunning -= 1;
      refreshNote = null;
      events.emit('change');
    }
  });
  refreshQueue = run.catch(() => {});
  return run;
}

async function runPrepare(title, onProgress) {
  const entryOf = () => (typeof title === 'string' ? syncState.readOutbox(dataPath()).entries[title] : null);
  if (!entryOf()) {
    throw new Error('אין בדף הזה עריכה מקומית שממתינה להעלאה');
  }
  // The edit as the local wiki has it now: its newest revision
  await scan();
  const entry = entryOf();
  if (!entry) {
    throw new Error('אין בדף הזה עריכה מקומית שממתינה להעלאה');
  }
  if (!resolvable(entry)) {
    throw new Error('את ההתנגשות של העריכה הזו אי אפשר לפתור בטופס העריכה המקומי');
  }
  const status = serverManager.getStatus();
  if (status.devMode) {
    throw new Error('במצב פיתוח האפליקציה אינה פונה לאתר');
  }
  if (status.syncBlocked) {
    throw new Error(status.syncBlocked.message);
  }
  if (!status.running) {
    throw new Error('יש להפעיל את השרתים לפני פתרון התנגשות');
  }
  if (!account.getStatus().loggedIn) {
    throw new Error('כדי לפתור התנגשות צריך להתחבר לאתר: הגרסה הנוכחית של הדף מתבקשת ממנו');
  }
  // The site's current revision of the page: asked, never guessed
  const current = await siteRevision({ title });
  if (!current) {
    throw new Error('הדף לא נמצא באתר (אולי נמחק), ולכן אין גרסה לפתור מולה');
  }
  let record = syncState.readPages(dataPath())[title];
  let imported;
  if (record && record.rev === current.revid && record.sha1) {
    imported = { title, revision: { id: record.rev, timestamp: record.timestamp, sha1: record.sha1 } };
  } else {
    if (!refresher) {
      throw new Error('ייבוא מהאתר אינו זמין');
    }
    onProgress('מייבא את הדף מהאתר...');
    const [result] = await refresher([{ title, minRev: current.revid }], { onProgress });
    if (!result || !result.refreshed) {
      throw new Error(`לא הצלחתי לייבא את הדף מהאתר: ${(result && result.error) || 'סיבה לא ידועה'}`);
    }
    imported = result;
    record = syncState.readPages(dataPath())[title];
  }
  if (!record || !record.sha1 || record.rev !== Number(imported.revision.id)) {
    throw new Error('הגרסה שיובאה לא נרשמה כגרסה של האתר');
  }
  // Nothing to resolve, seen here now that the site's revision is here:
  // settled with no form
  const settled = await serial('settle', () => settleHere(entry, record));
  if (settled) {
    events.emit('change');
    return settled;
  }
  // The site's revision must be the page's current one here: the edit page
  // merges into the current revision. Older than the edit by the clock, the
  // import put it under the edit: then its text is put on top, as a revision
  // of its own (bringSiteRevisionUp)
  let outcome = await importedOutcome(imported);
  let siteCopy = false;
  if (outcome.status === 'underLocal') {
    // In the scans' queue (an import scans, so it is done before): the edit
    // looked at again, and nothing saved over a revision made since
    const copy = await serial('siteCopy', async () => {
      await runScan();
      const latest = entryOf();
      if (!latest || latest.localRev !== entry.localRev || !resolvable(latest)) {
        throw new Error('העריכה השתנתה מאז שהתחיל הפתרון. יש לעיין בה שוב');
      }
      const made = await bringSiteRevisionUp(latest, record, onProgress);
      await runScan();
      return made;
    });
    if (copy.sameText) {
      events.emit('change');
      return { title, settled: 'uploaded', message: SETTLED_SAME_TEXT };
    }
    outcome = { status: 'done', importedLocalRev: copy.localRev };
    siteCopy = true;
  } else if (outcome.status !== 'done') {
    throw new Error(outcome.error);
  }
  // As the import's scans left it
  const now = entryOf();
  if (!resolvable(now)) {
    throw new Error('העריכה השתנתה בזמן הייבוא. יש לעיין בה שוב');
  }
  const { text } = await localWiki.revisionText(now.localRev);
  // Against the local revision the edit was made on, also when it is not
  // known which revision of the site that one is (baseUnknown): MediaWiki
  // merges the edit's changes from it into the site's revision. Against the
  // current one only where no such revision is known
  const againstCurrent = !now.baseLocalRev || !(await baseTextSha1(now.baseLocalRev, title));
  return {
    title,
    text,
    summary: now.summary || '',
    editRevId: againstCurrent ? outcome.importedLocalRev : now.baseLocalRev,
    againstCurrent,
    siteCopy
  };
}

const SETTLED_SAME_TEXT = 'הטקסט של העריכה זהה לגרסה הנוכחית שבאתר, ולכן אין מה להעלות. העריכה הוסרה מהרשימה';
const SETTLED_ON_SITE_TEXT = 'העריכה נעשתה על הטקסט של הגרסה הנוכחית שבאתר, ולכן אין התנגשות. היא ממתינה להעלאה';

const textSha1 = text => crypto.createHash('sha1').update(text, 'utf8').digest('hex');

// The SHA-1 (hexadecimal) of the text of the local revision `revId`
async function localTextSha1(revId) {
  return textSha1((await localWiki.revisionText(revId)).text);
}

// The same for the local revision an edit of `title` was made on
// (baseLocalRev), or null where it is no revision of that page here (no such
// revision, or another page's): no revision to merge from. Any other failure
// rejects: it must not turn a merge into an overwrite.
async function baseTextSha1(revId, title) {
  let found;
  try {
    found = await localWiki.revisionText(revId);
  } catch (error) {
    if (error.missingRevision) {
      return null;
    }
    throw error;
  }
  return found.title === title ? textSha1(found.text) : null;
}

// With the site's current revision here (`record`, after the import), what
// needs no form (in the scans' queue, after a scan; `entry` as the
// resolution began). Resolves with { title, settled, message }, or null for
// the edit page:
// - the edit's text is the site's text: nothing to upload, as when the site
//   answers nochange; taken for uploaded (an anchor), and off the list
//   (settled: 'uploaded');
// - an edit whose base was not known (the owner's decision, 8 December 2026),
//   or any other conflict to resolve (whose base is a revision of the site
//   other than the current one, with the same text: reverted to it, say),
//   made on a local revision whose text is the site's revision's, by the
//   SHA-1 of its text here, while the edit is the page's current revision:
//   made on the site's current text, so no conflict. Pending on the site's
//   revision (settled: 'pending'), which the scans keep as for any edit
//   whose base is fixed: they do not walk it again (runScan, 'same'), and a
//   newer import marks it as it marks any.
// Where the site's revision was imported on top of the edit (newer), the
// second goes through the edit page all the same: an edit that is not the
// page's current revision is a conflict to the scans (newerImported). The
// merge there is MediaWiki's, from the edit's local revision.
async function settleHere(entry, record) {
  const { title } = entry;
  await runScan();
  const outbox = syncState.readOutbox(dataPath());
  const latest = outbox.entries[title];
  if (!latest || latest.localRev !== entry.localRev) {
    throw new Error('העריכה השתנתה מאז שהתחיל הפתרון. יש לעיין בה שוב');
  }
  if (!resolvable(latest)) {
    // The import showed the edit's base (its revision was the site's)
    if (latest.status === 'pending' && latest.base && latest.base.rev === record.rev) {
      return { title, settled: 'pending', message: SETTLED_ON_SITE_TEXT };
    }
    throw new Error('העריכה השתנתה בזמן הייבוא. יש לעיין בה שוב');
  }
  const wanted = base36ToHex(record.sha1);
  if (await localTextSha1(latest.localRev) === wanted) {
    outbox.anchors[title] = { localRev: latest.localRev, siteRev: record.rev, siteTimestamp: record.timestamp };
    delete outbox.entries[title];
    forgetResolution(outbox, latest.pageId);
    syncState.writeOutbox(dataPath(), outbox);
    return { title, settled: 'uploaded', message: SETTLED_SAME_TEXT };
  }
  if (latest.baseLocalRev) {
    const top = await currentLocalRevision(title);
    if (top && top.revid === latest.localRev && await baseTextSha1(latest.baseLocalRev, title) === wanted) {
      Object.assign(latest, {
        base: { rev: record.rev, timestamp: record.timestamp }, baseUnknown: false, status: 'pending', conflict: null, lastError: null
      });
      syncState.writeOutbox(dataPath(), outbox);
      return { title, settled: 'pending', message: SETTLED_ON_SITE_TEXT };
    }
  }
  return null;
}

// The local wiki's system user that edit.php saves as, and the summary of the
// copy it saves
const SITE_COPY_USER = 'Maintenance script';
const SITE_COPY_SUMMARY = 'הגרסה שבאתר (לפתרון התנגשות)';

// The current revision of `title` here: { revid, parentid, timestamp, sha1 (hexadecimal), user }, or null
async function currentLocalRevision(title) {
  const { query } = await localWiki.api({ action: 'query', prop: 'revisions', titles: title, rvprop: 'ids|timestamp|sha1|user' });
  const page = query && query.pages && query.pages[0];
  return (page && page.revisions && page.revisions[0]) || null;
}

function recordSiteCopy(pageId, localRev, record) {
  const outbox = syncState.readOutbox(dataPath());
  outbox.siteCopies[String(Number(pageId))] = { localRev, siteRev: record.rev, siteTimestamp: record.timestamp, sha1: record.sha1 };
  syncState.writeOutbox(dataPath(), outbox);
}

// The site's revision `record` names was imported under the local edit of
// `entry` (it is older by the clock), so the local edit page would have
// nothing to merge with. Its text is saved on top of the page, as a new
// revision of the local wiki's system user (edit.php), which the scan never
// takes for the user's edit; and remembered (siteCopies, by page) as standing
// for that revision of the site, once its SHA-1 is checked to be the site's.
// A copy already on top (asked again, or recorded before the app stopped) is
// taken as it is, never made twice. The page's current revision must be the
// edit itself, or a revision of the system user (a copy, of this or an older
// revision of the site): nothing is saved over a revision made since.
// The edit's text may be the site's text already: then there is nothing to
// upload, as when the site answers nochange, and the edit is taken for
// uploaded (an anchor). Resolves with { localRev } or { sameText: true };
// rejects (Hebrew) when the text cannot be copied exactly: with nothing
// changed, but for a saved revision that came out other than the site's
// text, which is left on top (and is not taken for a copy).
async function bringSiteRevisionUp(entry, record, onProgress) {
  const wanted = base36ToHex(record.sha1);
  const top = await currentLocalRevision(entry.title);
  if (!top) {
    throw new Error('הדף לא נמצא בוויקי המקומי');
  }
  if (top.user === SITE_COPY_USER && top.sha1 === wanted) {
    recordSiteCopy(entry.pageId, top.revid, record);
    return { localRev: top.revid };
  }
  if (top.revid !== entry.localRev && top.user !== SITE_COPY_USER) {
    throw new Error('בדף המקומי יש גרסה חדשה מהעריכה. יש לעיין בה שוב');
  }
  if (top.revid === entry.localRev && top.sha1 === wanted) {
    const outbox = syncState.readOutbox(dataPath());
    outbox.anchors[entry.title] = { localRev: entry.localRev, siteRev: record.rev, siteTimestamp: record.timestamp };
    syncState.writeOutbox(dataPath(), outbox);
    return { sameText: true };
  }
  // The site's revision as imported here: by its time and its SHA-1
  const { query } = await localWiki.api({
    action: 'query', prop: 'revisions', titles: entry.title, rvprop: 'ids|timestamp|sha1',
    rvstart: record.timestamp, rvend: record.timestamp, rvlimit: '50'
  });
  const page = query && query.pages && query.pages[0];
  const imported = ((page && page.revisions) || []).find(revision => revision.timestamp === record.timestamp && revision.sha1 === wanted);
  if (!imported) {
    throw new Error('הגרסה שיובאה מהאתר לא נמצאה בוויקי המקומי');
  }
  const { text } = await localWiki.revisionText(imported.revid);
  if (crypto.createHash('sha1').update(text, 'utf8').digest('hex') !== wanted) {
    throw new Error('הטקסט של הגרסה שיובאה אינו הטקסט של הגרסה שבאתר');
  }
  // Saving may change a text (MediaWiki's pre-save transform): then it would
  // not be the site's text, and nothing is saved
  if (await localWiki.preSaveText(entry.title, text) !== text) {
    throw new Error('הוויקי המקומי היה משנה את הטקסט של הגרסה שבאתר בשמירה (למשל חתימה או "subst"), ולכן אי אפשר להציג אותה מעל העריכה. אפשר להעתיק את הטקסט או לוותר על העריכה');
  }
  onProgress('מציג את הגרסה שבאתר בדף המקומי...');
  // "--": a title may start with "-"
  await serverManager.runMaintenance('edit', ['--summary', SITE_COPY_SUMMARY, '--nocreate', '--', entry.title], {
    label: 'edit.php',
    input: Readable.from([Buffer.from(text, 'utf8')])
  });
  const saved = await currentLocalRevision(entry.title);
  if (!saved || saved.revid === top.revid) {
    throw new Error('הגרסה שבאתר לא נשמרה בדף המקומי');
  }
  if (saved.user !== SITE_COPY_USER || saved.sha1 !== wanted) {
    throw new Error('בראש הדף המקומי נשמרה גרסה שהטקסט שלה שונה מהגרסה שבאתר, ולכן היא לא משמשת לפתרון. העריכה שלך שמורה בהיסטוריה של הדף');
  }
  recordSiteCopy(entry.pageId, saved.revid, record);
  return { localRev: saved.revid };
}

function uploadBatch(items, onProgress) {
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
    const report = result => {
      results.push(result);
      tell(onProgress, result);
    };
    const session = { token: null };
    let stopped = null;
    const chosen = new Map();
    for (const item of items) {
      const [title, localRev] = typeof item === 'string' ? [item, null] : [item && item.title, item && item.localRev];
      if (typeof title === 'string' && !chosen.has(title)) {
        chosen.set(title, Number.isInteger(localRev) ? localRev : null);
      }
    }
    for (const [title, chosenRev] of chosen) {
      if (stopped) {
        report({ title, result: 'notTried', message: stopped });
        continue;
      }
      if (!uploadAllowed(title)) {
        report({ title, result: 'refused', message: `בשלב הפיתוח אפשר להעלות עריכות לאתר רק בדף ${UPLOAD_ALLOWED_TITLES.join(', ')}` });
        continue;
      }
      const entry = syncState.readOutbox(dataPath()).entries[title];
      if (!entry) {
        report({ title, result: 'failed', message: 'אין בדף הזה עריכה מקומית שממתינה להעלאה' });
        continue;
      }
      if (!uploadable(entry)) {
        report({ title, result: 'conflict', reason: reasonOf(entry), message: CONFLICTS[reasonOf(entry)] || reasonOf(entry) });
        continue;
      }
      if (chosenRev !== null && entry.localRev !== chosenRev) {
        report({ title, result: 'changed', message: 'העריכה השתנתה מאז שנבחרה. יש לעיין בה שוב' });
        continue;
      }
      tell(onProgress, { title, result: 'sending' });
      try {
        report(await uploadEntry(entry, session));
      } catch (error) {
        const message = describeError(error);
        updateEntry(title, current => {
          current.lastError = { at: new Date().toISOString(), message };
          if (error.maybeSaved) {
            current.sentUnconfirmed = true;
          }
        });
        report({ title, result: 'failed', message });
        if (stopsBatch(error)) {
          stopped = message;
        }
      }
    }
    return results;
  });
}

// A listener's failure is not the upload's
function tell(listener, result) {
  try {
    listener(result);
  } catch (error) {
    console.error('An upload progress listener failed:', error.message);
  }
}

// Give up on the edit of `title`, as the user asked: it leaves the list, and
// is not uploaded. Nothing changes in the local wiki: the edit stays in the
// page's history. While it is the page's current revision a scan does not
// bring it back; a later local edit of the page is a new edit, on the base
// the usual rules find under it (which takes the given-up changes along: the
// screen says so, includesDiscarded). Rejects (Hebrew) when there is no such
// edit.
function discard(title) {
  return serial('discard', async () => {
    const outbox = syncState.readOutbox(dataPath());
    const entry = typeof title === 'string' ? outbox.entries[title] : null;
    if (!entry) {
      throw new Error('אין בדף הזה עריכה מקומית שממתינה להעלאה');
    }
    delete outbox.entries[title];
    const key = String(entry.pageId);
    outbox.dismissed[key] = [...new Set([...(outbox.dismissed[key] || []), entry.localRev])];
    syncState.writeOutbox(dataPath(), outbox);
    return true;
  });
}

// What the screen shows of the edit of `title`, against its base:
//   { kind: 'diff', html, baseLocalRev }  the local wiki's own diff (table rows)
//   { kind: 'new', text }                 a page made here: all of it is new
//   { kind: 'none', message }             no revision to show it against
// Rejects (Hebrew) when there is no such edit, or the local wiki cannot say.
async function describeEdit(title) {
  const entry = typeof title === 'string' ? syncState.readOutbox(dataPath()).entries[title] : null;
  if (!entry) {
    throw new Error('אין בדף הזה עריכה מקומית שממתינה להעלאה');
  }
  if (entry.baseLocalRev) {
    return { kind: 'diff', html: await localWiki.compare(entry.baseLocalRev, entry.localRev), baseLocalRev: entry.baseLocalRev };
  }
  if (!entry.base && !entry.baseUnknown) {
    return { kind: 'new', text: (await localWiki.revisionText(entry.localRev)).text };
  }
  return { kind: 'none', message: 'לא נמצאה בוויקי המקומי הגרסה שעליה נעשתה העריכה, ולכן אי אפשר להציג את ההבדלים' };
}

// The local text of the edit of `title` (for the user to copy)
async function localText(title) {
  const entry = typeof title === 'string' ? syncState.readOutbox(dataPath()).entries[title] : null;
  if (!entry) {
    throw new Error('אין בדף הזה עריכה מקומית שממתינה להעלאה');
  }
  return (await localWiki.revisionText(entry.localRev)).text;
}

module.exports = {
  events, configure, scan, upload, prepareResolution, RESOLVABLE, refreshPages, retryRefreshes, describeRefresh, dismissRefresh, setRefresher, REFRESH_STATUS, discard, describeEdit, localText, getStatus, recordResolution, RESOLVED_KINDS, uploadAllowed, restricted, UPLOAD_ALLOWED_TITLES, EDIT_TAG, CONFLICTS,
  _internal: { localWiki, scanStatement, chainStatement, findBase, reaches, uploadAllowed, bringSiteRevisionUp, settleHere, baseTextSha1, localTextSha1, SCAN_MARKER, CHAIN_MARKER, LOCAL_ADDRESSES, SYSTEM_USERS }
};
