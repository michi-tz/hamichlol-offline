// What synchronisation with the site keeps between runs, in the app's data
// folder (next to run-state.json):
//
//   sync-state.json  the imports done so far, and the work they left to do in
//                    the background (see background.js):
//                    { imports: [{ file, importedAt, generator, pages }],
//                      pending: { refreshLinks, searchIndex, since } | null,
//                      lastBackgroundError: { at, message } | null }
//   sync-pages.json  for every imported page, the site's revision it was
//                    imported at: { "<title>": { rev, timestamp, sha1 } } (sha1:
//                    base 36, as the export has it; not in records written
//                    before it was kept, nor in those an upload wrote). Uploading
//                    a local edit sends it as the base revision, so the site
//                    can tell whether the page changed there in the meantime.
//                    Kept apart from sync-state.json: it holds an entry for
//                    every page, hundreds of thousands of them. An upload
//                    moves a page to the revision it made on the site.
//   sync-outbox.json the local edits waiting to be uploaded, each with the
//                    site's revision it was made on (its base), fixed when the
//                    edit is first seen; and, for every page uploaded, which
//                    local revision became which revision of the site (see
//                    outbox.js):
//                    { entries: { "<title>": { title, ns, pageId, localRev,
//                        localTimestamp, summary, base: { rev, timestamp } | null,
//                        baseUnknown, status: 'pending' | 'conflict', conflict,
//                        pageState: null | 'pageGone' | 'pageReplaced',
//                        baseLocalRev (the local revision the base is: what
//                          the edit is shown against), includesDiscarded,
//                        afterMerge, sentUnconfirmed (an earlier revision of
//                          the edit was sent, and no answer came),
//                        showsSiteCopy (the page's current revision here is
//                          its copy of the site's revision, below),
//                        lastError, firstSeen } },
//                      anchors: { "<title>": { localRev, siteRev, siteTimestamp } },
//                      dismissed: { "<pageId>": [localRev, ...] } (local
//                        revisions the user gave up on, by page, until a
//                        revision not made here is the page's current),
//                      merged: { "<pageId>": [localRev, ...] } (local
//                        revisions the site took into a merge with a change
//                        made there, likewise until the page is imported again),
//                      refreshes: { "<title>": { title, pageId, localRev, siteRev,
//                        otherChange, warning, status ('pending' | 'done' |
//                        'underLocal' | 'deleted'), error, importedLocalRev, at } }
//                        (the uploads the site merged, and the import of their
//                        page from the site: outbox.refreshPages),
//                      siteCopies: { "<pageId>": { localRev, siteRev,
//                        siteTimestamp, sha1 } } (a revision of the site's
//                        text saved here on top of a local edit, for resolving
//                        its conflict, and the revision of the site it stands
//                        for: outbox.bringSiteRevisionUp),
//                      resolved: { "<pageId>": { kind } } (the strongest
//                        kind of form the page's edit waiting to be uploaded
//                        was saved from in resolving its conflicts, which the
//                        question before its upload names:
//                        outbox.recordResolution) }
//
// All are written aside and renamed, so a crash never leaves half a file.

const fs = require('fs');
const path = require('path');

const STATE_FILE = 'sync-state.json';
const PAGES_FILE = 'sync-pages.json';
const OUTBOX_FILE = 'sync-outbox.json';
// The imports listed in the state; older ones are dropped
const MAX_IMPORTS_KEPT = 50;

function emptyState() {
  return { imports: [], pending: null, lastBackgroundError: null };
}

function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return fallback();
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    // A damaged file is kept aside for inspection, and must not stop the app
    console.error(`${file} is damaged, starting over: ${error.message}`);
    fs.renameSync(file, `${file}.damaged`);
    return fallback();
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, file);
}

function readState(dataPath) {
  return { ...emptyState(), ...readJson(path.join(dataPath, STATE_FILE), emptyState) };
}

function writeState(dataPath, state) {
  writeJson(path.join(dataPath, STATE_FILE), state);
}

// Change the state through `change(state)`, which changes it in place
function updateState(dataPath, change) {
  const state = readState(dataPath);
  change(state);
  state.imports = state.imports.slice(-MAX_IMPORTS_KEPT);
  writeState(dataPath, state);
  return state;
}

function readPages(dataPath) {
  return readJson(path.join(dataPath, PAGES_FILE), () => ({}));
}

// Record the site's revisions of imported pages ([{ title, revId, timestamp,
// sha1 }]). A page keeps the newest revision recorded for it: a file exported
// earlier, imported after a newer one, does not move it back (importDump.php
// does not make the older revision the page's current one either). The
// revision's SHA-1 (base 36, as the export has it) is kept where the export
// gave one: with the timestamp, it tells the imported revision in the local
// wiki apart (outbox.js). Returns { added, updated }.
function recordPages(dataPath, pages) {
  const known = readPages(dataPath);
  let added = 0;
  let updated = 0;
  let changed = false;
  const recordOf = page => ({ rev: page.revId, timestamp: page.timestamp, ...(page.sha1 ? { sha1: page.sha1 } : {}) });
  for (const page of pages) {
    const entry = known[page.title];
    if (!entry) {
      added++;
    } else if ((page.timestamp || '') > (entry.timestamp || '') ||
      ((page.timestamp || '') === (entry.timestamp || '') && page.revId > entry.rev)) {
      updated++;
    } else {
      if (page.revId === entry.rev && page.sha1 && !entry.sha1) {
        // The same revision, recorded before its SHA-1 was kept
        entry.sha1 = page.sha1;
        changed = true;
      }
      continue;
    }
    known[page.title] = recordOf(page);
  }
  if (added || updated || changed) {
    writeJson(path.join(dataPath, PAGES_FILE), known);
  }
  return { added, updated };
}

// Record that `title` is at the site's revision `rev` (of `timestamp`): the
// one an upload made, which is then the base of later edits of it
function setPageRevision(dataPath, title, rev, timestamp) {
  const known = readPages(dataPath);
  known[title] = { rev, timestamp };
  writeJson(path.join(dataPath, PAGES_FILE), known);
}

function emptyOutbox() {
  return { entries: {}, anchors: {}, dismissed: {}, merged: {}, refreshes: {}, siteCopies: {}, resolved: {} };
}

function readOutbox(dataPath) {
  const outbox = { ...emptyOutbox(), ...readJson(path.join(dataPath, OUTBOX_FILE), emptyOutbox) };
  outbox.dismissed = dismissedByPage(outbox.dismissed);
  outbox.merged = dismissedByPage(outbox.merged);
  for (const key of ['refreshes', 'siteCopies', 'resolved']) {
    if (!outbox[key] || typeof outbox[key] !== 'object' || Array.isArray(outbox[key])) {
      outbox[key] = {};
    }
  }
  // The first shape of resolved (by title, bound to one local revision,
  // 8e1103a) names no page: dropped
  for (const [key, record] of Object.entries(outbox.resolved)) {
    if (!/^[0-9]+$/.test(key) || !record || typeof record !== 'object' || 'localRev' in record) {
      delete outbox.resolved[key];
    }
  }
  return outbox;
}

// The edits given up on, by page. The first shape kept one by title
// ({ "<title>": { localRev, pageId } }): a second edit given up on under the
// same title took the first one's place.
function dismissedByPage(dismissed) {
  const byPage = {};
  for (const [key, value] of Object.entries(dismissed && typeof dismissed === 'object' ? dismissed : {})) {
    const [pageId, revs] = Array.isArray(value) ? [key, value] : [value && value.pageId, [value && value.localRev]];
    const valid = revs.map(Number).filter(rev => Number.isInteger(rev) && rev > 0);
    if (Number.isInteger(Number(pageId)) && Number(pageId) > 0 && valid.length > 0) {
      byPage[String(Number(pageId))] = [...new Set([...(byPage[String(Number(pageId))] || []), ...valid])];
    }
  }
  return byPage;
}

function writeOutbox(dataPath, outbox) {
  writeJson(path.join(dataPath, OUTBOX_FILE), outbox);
}

module.exports = {
  STATE_FILE, PAGES_FILE, OUTBOX_FILE, readState, writeState, updateState, readPages, recordPages, setPageRevision, readOutbox, writeOutbox
};
