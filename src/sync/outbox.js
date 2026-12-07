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
  changedOnSite: 'הדף השתנה באתר מאז הגרסה שעליה נעשתה העריכה',
  existsOnSite: 'כבר יש באתר דף בשם הזה',
  deletedOnSite: 'הדף נמחק מהאתר',
  mergedOnSite: 'האתר מיזג את העריכה עם שינוי אחר שנעשה בו בינתיים. יש לייבא את הדף מחדש לפני העלאה נוספת',
  pageGone: 'הדף נמחק או הועבר בוויקי המקומי',
  pageReplaced: 'בשם הדף יש עכשיו דף אחר בוויקי המקומי (למשל הפניה שנשארה אחרי העברה)'
};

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

// What the page and the menu show: { pending, conflicts, entries, busy, problem }
function getStatus() {
  const { entries } = syncState.readOutbox(dataPath());
  const list = Object.values(entries)
    .sort((a, b) => String(a.firstSeen).localeCompare(String(b.firstSeen)) || a.title.localeCompare(b.title))
    .map(entry => ({
      ...entry,
      conflictMessage: reasonOf(entry) ? CONFLICTS[reasonOf(entry)] || reasonOf(entry) : null,
      uploadable: uploadable(entry),
      allowed: uploadAllowed(entry.title)
    }));
  return {
    restricted: restricted(),
    pending: list.filter(uploadable).length,
    conflicts: list.filter(entry => !uploadable(entry)).length,
    entries: list,
    busy,
    problem: scanProblem
  };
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
// SHA-1, and it must match (for an edit whose base was unknown).
// baseLocalRev: the local revision the base is (the anchor's, or the nearest
// one not made here, also when it is not known to be the site's), which the
// edit is shown against; null for a new page.
function findBase(top, chain, anchor, record, { strict = false } = {}) {
  let revision = top;
  // Each local revision at most once, so a loop in the data cannot hang it
  for (let step = 0; step <= chain.size; step++) {
    const parentId = Number(revision.rev_parent_id);
    if (anchor && parentId === anchor.localRev) {
      return { base: { rev: anchor.siteRev, timestamp: anchor.siteTimestamp }, baseUnknown: false, baseLocalRev: parentId };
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
  const dismissed = outbox.dismissed;
  // Given up on, by page: { pageId: [localRev] }
  const givenUp = pageId => dismissed[String(Number(pageId))] || [];
  // Neither those uploaded as they are, nor those the user gave up on
  const skippedRevs = [...Object.values(outbox.anchors).map(anchor => anchor.localRev), ...Object.values(dismissed).flat()];
  const pageIds = [...recorded.map(entry => entry.pageId), ...Object.keys(dismissed).map(Number)];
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
  const fromOf = edit => (edit.walk.kind === 'back' ? edit.walk.from : edit.anchor ? edit.anchor.localRev : 0);
  const needed = edits.filter(edit => edit.walk.kind === 'back' ||
    (['new', 'repair', 'fill'].includes(edit.walk.kind) &&
      findBase(edit.top, new Map(), edit.anchor, edit.record, { strict: edit.walk.kind === 'repair' }).needsChain));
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
        const found = findBase(top, chain, anchor, record, { strict: true });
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
        const found = findBase(top, chain, anchor, record);
        // Only where it is the base fixed for the edit
        const same = entry.base ? Boolean(found.base) && found.base.rev === entry.base.rev : !found.base;
        entry.baseLocalRev = same && found.baseLocalRev !== undefined ? found.baseLocalRev : null;
        break;
      }
      case 'same':
        // Edited again: the newest text goes up, on the base of the first edit
        Object.assign(entry, latest);
        break;
      default: {
        const found = findBase(top, chain, anchor, record);
        const baseUnknown = !found.base && found.baseUnknown !== false;
        // Made on an edit the user gave up on, of this page: its changes go
        // up with this one
        entry = {
          title,
          pageId: Number(top.page_id),
          ...latest,
          base: found.base || null,
          baseUnknown,
          baseLocalRev: found.baseLocalRev === undefined ? null : found.baseLocalRev,
          status: baseUnknown ? 'conflict' : 'pending',
          conflict: baseUnknown ? 'baseUnknown' : null,
          pageState: null,
          includesDiscarded: givenUp(top.page_id).some(rev => reaches(top, chain, rev)),
          lastError: null,
          firstSeen: now
        };
        outbox.entries[title] = entry;
      }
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

  forgetDismissed(outbox, pages, known, titleOf);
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
function forgetDismissed(outbox, pages, known, titleOf) {
  for (const pageId of Object.keys(outbox.dismissed)) {
    const page = pages.get(Number(pageId));
    if (!page) {
      continue;
    }
    const imported = Number(page.is_local) !== 1 ||
      (titleOf !== null && isRecorded(page.rev_timestamp, page.sha1, known[titleOf(page)]));
    if (imported) {
      delete outbox.dismissed[pageId];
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

// The site's current revision of `title`: { revid, timestamp }, or null when
// there is no such page; and the site's time now (`now`)
async function siteRevision(title) {
  const answer = await account.apiGet({ action: 'query', prop: 'revisions', titles: title, rvprop: 'ids|timestamp', curtimestamp: '1' });
  const page = answer.query && answer.query.pages && answer.query.pages[0];
  if (!page || page.invalid) {
    throw new remote.ApiError('invalidtitle', `האתר לא קיבל את שם הדף ${title}${page && page.invalidreason ? `: ${page.invalidreason}` : ''}`);
  }
  const now = answer.curtimestamp || null;
  if (page.missing || !page.revisions || page.revisions.length === 0) {
    return { current: null, now };
  }
  return { current: { revid: page.revisions[0].revid, timestamp: page.revisions[0].timestamp }, now };
}

async function csrfToken() {
  const answer = await account.apiGet({ action: 'query', meta: 'tokens', type: 'csrf' });
  return answer.query.tokens.csrftoken;
}

// An error that every following edit would get too (the batch stops)
function stopsBatch(error) {
  return error instanceof remote.SiteUnreachableError || error instanceof remote.AuthError ||
    (error instanceof remote.ApiError && (STOP_ERRORS.includes(error.code) || /^internal_api_error/.test(error.code || '') ||
      (error.status !== null && error.status >= 500)));
}

// What went wrong, as the user is told it
function describeError(error) {
  if (error instanceof remote.AuthError || (error instanceof remote.ApiError && error.code === 'assertuserfailed')) {
    return `האתר לא קיבל את ההתחברות: ${error.message}`;
  }
  return error.message;
}

// Upload the edit `entry` (uploadable). `session.token` holds the edit token
// of the batch. Resolves with the result of the title; throws what keeps it
// pending (see upload()).
async function uploadEntry(entry, session) {
  const { title } = entry;
  const { text } = await localWiki.revisionText(entry.localRev);
  const { current, now } = await siteRevision(title);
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
    // The site checks again, should the page change in the meantime. Not
    // basetimestamp: with it, MediaWiki takes a change by the same account
    // since then for no conflict (EditPage, userWasLastToEdit), and the edit
    // would overwrite it.
    Object.assign(params, { baserevid: String(entry.base.rev), nocreate: '1' });
  } else {
    params.createonly = '1';
  }
  if (now) {
    // A page deleted on the site after this time is not created again
    params.starttimestamp = now;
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
    throw new Error(`האתר לא שמר את העריכה (${edit.result || 'אין תשובה'}). כדאי לבדוק את הדף באתר`);
  }
  const unchanged = Boolean(edit.nochange) && current !== null;
  if (unchanged) {
    // No new revision: the site's text was already the edit's. Only while the
    // page is still at the base: otherwise the site merged it into a newer
    // revision, which happened to have it already
    const after = await siteRevision(title);
    if (!after.current || after.current.revid !== current.revid) {
      return conflictResult(title, 'mergedOnSite');
    }
  }
  if (!unchanged && (!Number.isInteger(edit.newrevid) || typeof edit.newtimestamp !== 'string' || !edit.newtimestamp)) {
    throw new Error('האתר ענה שהעריכה נשמרה, אבל לא מסר את הגרסה החדשה. יש לבדוק את הדף באתר לפני שמנסים שוב');
  }
  // The page the site saved the edit on must be the base: when the page
  // changed meanwhile, MediaWiki merges changes that do not overlap, and the
  // revision it saves is not the local text
  if (!unchanged && Number(edit.oldrevid || 0) !== (entry.base ? entry.base.rev : 0)) {
    return conflictResult(title, 'mergedOnSite');
  }
  // The text the site has now: the new revision, or the base when the edit
  // changed nothing (the text was already there)
  const siteRev = unchanged ? current.revid : edit.newrevid;
  const siteTimestamp = unchanged ? current.timestamp : edit.newtimestamp;
  // The anchor first, whatever became of the entry meanwhile: once it is
  // kept, the edit is not pending. (Should the app stop before it is kept,
  // the edit is still pending on a base the site has moved on from: a
  // conflict, never a second upload. Should it stop after, the next scan
  // brings the record up to the anchor.)
  const outbox = syncState.readOutbox(dataPath());
  delete outbox.entries[title];
  outbox.anchors[title] = { localRev: entry.localRev, siteRev, siteTimestamp };
  syncState.writeOutbox(dataPath(), outbox);
  if (!unchanged) {
    syncState.setPageRevision(dataPath(), title, siteRev, siteTimestamp);
  }
  return { title, result: 'uploaded', siteRev, nochange: unchanged };
}

// Upload the pending edits of `items`, as the user asked: titles, or
// { title, localRev }, the local revision the user chose (the list shows):
// should the page have been edited again since, that title is not sent. Rejects
// (Hebrew) when nothing can be uploaded now; otherwise resolves with a result
// for each title: { title, result, message } where result is
//   'uploaded'  sent (siteRev: the site's revision now; nochange: the site
//               already had the text)
//   'conflict'  not sent, or merged by the site: the edit must be resolved
//               first (reason)
//   'refused'   not sent: not allowed (the experiments page only, for now)
//   'changed'   not sent: the edit is no longer at the revision chosen; it
//               stays pending, to be looked at again
//   'failed'    not sent, or not known to be saved: the site refused it
//               (protected page, edit filter, ...) or it could not be read
//               here; it stays pending, with the reason (lastError)
//   'notTried'  not sent: an earlier title stopped the batch (the site could
//               not be reached, refused the account, is read-only, ...)
// `onProgress(result)` is told as it goes: { title, result: 'sending' } before
// an edit is sent, and each title's result.
function upload(items, { onProgress = () => {} } = {}) {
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
  events, configure, scan, upload, discard, describeEdit, localText, getStatus, uploadAllowed, restricted, UPLOAD_ALLOWED_TITLES, EDIT_TAG, CONFLICTS,
  _internal: { scanStatement, chainStatement, findBase, reaches, uploadAllowed, SCAN_MARKER, CHAIN_MARKER, LOCAL_ADDRESSES, SYSTEM_USERS }
};
