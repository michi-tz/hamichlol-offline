// Importing content from the site into the local wiki.
//
// For now from a file the user exported from the site (Special:Export) and
// chose; packages listed in a manifest the site publishes will come through
// the same importExportFile(), once their format is agreed on with the site's
// operators (see docs/sync-sketch.md).
//
// The file is the standard MediaWiki XML export. It is imported with
// importDump.php --no-updates, which is fast because it does not parse the
// pages; the link tables are filled afterwards, in the background (see
// background.js). For every page the app records the site's revision it was
// imported at (state.recordPages), which uploading local edits needs.
//
// Local edits waiting to be uploaded are looked for before the import starts
// (outbox.scan), so that each is recorded with its base before the import
// changes what sync-pages.json says; and again after it, which marks those
// the import brought another revision of the site for as conflicts.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const serverManager = require('../server-manager');
const wikiSettings = require('../wiki-settings');
const { readExport, decodeEntities } = require('./export-reader');
const syncState = require('./state');
const background = require('./background');
const outbox = require('./outbox');
const account = require('./account');
const { SITE_HOSTS } = require('./site');

// "1.46.4" from "MediaWiki 1.46.4" (the export's <generator>), else null
function generatorVersion(generator) {
  const match = /^MediaWiki (\d+)\.(\d+)(?:\.(\d+))?/.exec(generator || '');
  return match ? match.slice(1).filter(part => part !== undefined).join('.') : null;
}

// The branch ("1.46") of a version, as numbers to compare: [1, 46]
function branchOf(version) {
  const match = /^(\d+)\.(\d+)/.exec(version || '');
  return match ? [Number(match[1]), Number(match[2])] : null;
}

// Refuse an export from another site, or from a newer branch of MediaWiki
// than the local wiki's: its revisions could not be uploaded back, or the
// local wiki could misread it. A newer patch release of the same branch is
// accepted: patch releases do not change the export format.
function checkSource(siteinfo, localVersion) {
  let host = null;
  try {
    host = new URL(siteinfo.base).hostname;
  } catch (error) {
    // No base: below
  }
  if (!host || !SITE_HOSTS.includes(host)) {
    throw new Error(`הקובץ לא יוצא מאתר המכלול${host ? ` אלא מ-${host}` : ''}. אפשר לייבא רק ייצוא מהאתר, כדי שעריכות יוכלו לעלות אליו`);
  }
  const version = generatorVersion(siteinfo.generator);
  const exported = branchOf(version);
  const local = branchOf(localVersion);
  if (!exported) {
    throw new Error('בקובץ לא רשומה גרסת מדיה־ויקי שבה נוצר');
  }
  if (local && (exported[0] > local[0] || (exported[0] === local[0] && exported[1] > local[1]))) {
    throw new Error(`הקובץ נוצר במדיה־ויקי ${version}, חדשה מהגרסה המקומית ${localVersion}. יש לשדרג את הוויקי לפני הייבוא`);
  }
  return version;
}

// The file as importDump.php reads it from its standard input: unpacked when
// it is compressed with gzip (importDump.php would unpack a file it opens
// itself only by its extension, and file names are not passed to it: PHP on
// Windows can misread a name with Hebrew letters)
function openForImport(file) {
  const source = fs.createReadStream(file);
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(2);
  try {
    fs.readSync(fd, head, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head[0] === 0x1f && head[1] === 0x8b) {
    const gunzip = zlib.createGunzip();
    source.on('error', error => gunzip.destroy(error));
    return source.pipe(gunzip);
  }
  return source;
}

// The imported templates and modules, as the database names them:
// [[namespace, title without the namespace, spaces as underscores], ...]
function transcludedTitles(pages) {
  return pages
    .filter(page => background.TRANSCLUDED_NAMESPACES.includes(page.ns))
    .map(page => [page.ns, page.title.slice(page.title.indexOf(':') + 1).replace(/ /g, '_')]);
}

// Import the export in `file` into the local wiki, whose servers must run.
// `onProgress(text)` hears what is being done. Resolves with
// { pages, added, updated, version }: the pages in the file, those recorded
// for the first time and those recorded at a newer revision.
// Imports run one at a time: the user's, and those after an upload
let importQueue = Promise.resolve();

function importExportFile(file, options = {}) {
  importsQueued += 1;
  const run = importQueue.then(() => runImport(file, options)).finally(() => {
    importsQueued -= 1;
  });
  importQueue = run.catch(() => {});
  return run;
}

async function runImport(file, { onProgress = () => {} } = {}) {
  const status = serverManager.getStatus();
  if (status.devMode) {
    throw new Error('במצב פיתוח אין ויקי אמיתי לייבא אליו');
  }
  if (status.syncBlocked) {
    throw new Error(status.syncBlocked.message);
  }
  if (!status.running) {
    throw new Error('יש להפעיל את השרתים לפני הייבוא');
  }
  const { dataPath, mediaWikiPath } = serverManager.getPaths();

  onProgress('קורא את הקובץ...');
  const { siteinfo, pages } = await readExport(file);
  const version = checkSource(siteinfo, status.tools.mediawiki.version);
  if (pages.length === 0) {
    throw new Error('אין בקובץ דפים לייבא');
  }

  // Not without knowing the local edits: an edit first seen after the import
  // could be taken to be made on the revision the import brought
  onProgress('בודק אם יש עריכות מקומיות שממתינות להעלאה...');
  try {
    await outbox.scan();
  } catch (error) {
    throw new Error(`הייבוא לא התחיל, כי לא ניתן לבדוק אם יש בוויקי עריכות מקומיות שממתינות להעלאה. ייבוא לפני הבדיקה עלול לאבד את הגרסה של האתר שעליה הן נעשו.\n${error.message}`);
  }

  // Not side by side with the background work of an earlier import, which
  // goes on (with these pages too) once the import is done. Recorded before
  // the import starts, so pages imported by an import that is cut off are
  // seen to too, at the next start if need be: everything that follows the
  // import (recent changes, links, page counts, search) is background work.
  await background.stop();
  syncState.updateState(dataPath, state => {
    const known = new Set(((state.pending && state.pending.templates) || []).map(entry => JSON.stringify(entry)));
    for (const template of transcludedTitles(pages)) {
      known.add(JSON.stringify(template));
    }
    state.pending = {
      ...Object.fromEntries(background.ALL_PHASES.map(phase => [phase, true])),
      // The templates and modules of this import and of earlier ones not yet seen to
      templates: [...known].map(entry => JSON.parse(entry)),
      since: (state.pending && state.pending.since) || new Date().toISOString()
    };
  });

  onProgress(`מייבא ${pages.length.toLocaleString('he-IL')} דפים...`);
  try {
    await serverManager.runMaintenance('importDump', ['--no-updates', '--no-local-users'], {
      label: 'ייבוא הדפים (importDump.php)',
      input: openForImport(file)
    });
  } finally {
    // Pages that use a template the import changed are not marked as changed
    // (--no-updates): every cached page is thrown away, also after an import
    // that failed half-way, which may have changed templates already
    wikiSettings.invalidateCachedPages(mediaWikiPath);
  }
  const recorded = syncState.recordPages(dataPath, pages);
  // Edits of pages the import brought another revision of are conflicts now.
  // Should this fail, the next scan marks them: it compares with what is
  // recorded, whenever it runs.
  await outbox.scan().catch(error => console.error(`Looking for local edits after the import failed: ${error.message}`));

  syncState.updateState(dataPath, state => {
    state.imports.push({ file: path.basename(file), importedAt: new Date().toISOString(), generator: siteinfo.generator, pages: pages.length });
  });
  background.start({ afterImport: true });
  return { pages: pages.length, ...recorded, version };
}

// The most titles the action API takes in one request (for a user without
// the apihighlimits right). The request is a POST, so the length of the
// titles is not bounded by an address.
const TITLES_PER_REQUEST = 50;

// Imports waiting for, or running: what a re-import after an upload waits on
let importsQueued = 0;

function importBusy() {
  return importsQueued > 0;
}

// Import the current revision of pages from the site again, as the logged-in
// user: after an upload the site merged, so that the local page is the site's
// (see outbox.js, "refreshing"). `items`: [{ title, minRev }], minRev the
// site's revision the upload made (or null): an export of an older revision
// (a replica of the site's database that lags behind, say) is not imported.
// The site's own export (action=query&export: the XML of Special:Export, with
// <base>, <generator> and the <sha1> of each revision) goes through the same
// import as a file the user chose: the source check, the scans around it,
// the record of the revisions, the cache, the background work. Only those
// pages, at their current revision: not the templates they use.
// `onProgress(text)` hears what it waits for. Rejects (Hebrew) when it cannot
// be done now; otherwise resolves with a result for each title:
//   { title, refreshed: true, revision: { id, timestamp, sha1 } }  imported
//     (sha1: base 36, as the export has it)
//   { title, refreshed: false, error, missing }  not (missing: the site has no
//     such page)
async function refreshFromSite(items, { onProgress = () => {} } = {}) {
  const status = serverManager.getStatus();
  if (status.devMode) {
    throw new Error('במצב פיתוח אין ויקי אמיתי לייבא אליו');
  }
  if (status.syncBlocked) {
    throw new Error(status.syncBlocked.message);
  }
  if (!status.running) {
    throw new Error('יש להפעיל את השרתים לפני הייבוא');
  }
  const wanted = new Map();
  for (const item of items) {
    const { title, minRev } = typeof item === 'string' ? { title: item, minRev: null } : item || {};
    if (typeof title === 'string' && title && !wanted.has(title)) {
      wanted.set(title, Number.isInteger(minRev) ? minRev : null);
    }
  }
  if (wanted.size === 0) {
    throw new Error('לא נבחרו דפים לייבא');
  }
  const { dataPath } = serverManager.getPaths();
  const titles = [...wanted.keys()];
  const results = [];
  for (let start = 0; start < titles.length; start += TITLES_PER_REQUEST) {
    const batch = titles.slice(start, start + TITLES_PER_REQUEST);
    const failAll = message => results.push(...batch.map(title => ({ title, refreshed: false, error: message })));
    let xml;
    try {
      // As the user: the site's answers to the logged-in app pass where
      // anonymous ones may be challenged (Cloudflare)
      const answer = await account.apiPost({ action: 'query', titles: batch.join('|'), export: '1' });
      xml = answer.query && answer.query.export;
    } catch (error) {
      failAll(error.message);
      continue;
    }
    if (typeof xml !== 'string') {
      failAll('האתר לא החזיר את הדפים');
      continue;
    }
    const file = path.join(dataPath, `${REFRESH_FILE_PREFIX}${crypto.randomBytes(6).toString('hex')}.xml`);
    try {
      fs.writeFileSync(file, xml);
      // What the export holds, title by title: only what is there, and new
      // enough, is imported
      const { pages } = await readExport(file);
      const byTitle = new Map(pages.map(page => [page.title, page]));
      const fresh = [];
      for (const title of batch) {
        const page = byTitle.get(title);
        const minRev = wanted.get(title);
        if (!page) {
          results.push({ title, refreshed: false, missing: true, error: 'הדף לא נמצא באתר' });
        } else if (minRev !== null && !(page.revId >= minRev)) {
          results.push({ title, refreshed: false, error: `האתר החזיר גרסה ישנה של הדף (${page.revId}, ולא ${minRev} או חדשה ממנה). כדאי לנסות שוב מאוחר יותר` });
        } else {
          fresh.push(title);
        }
      }
      if (fresh.length === 0) {
        continue;
      }
      if (fresh.length < pages.length) {
        // The export with only those pages
        fs.writeFileSync(file, onlyPages(xml, new Set(fresh)));
      }
      if (importBusy()) {
        onProgress('ממתין לסיום ייבוא אחר...');
      }
      try {
        await importExportFile(file);
        for (const title of fresh) {
          const { revId, timestamp, sha1 } = byTitle.get(title);
          results.push({ title, refreshed: true, revision: { id: revId, timestamp, sha1 } });
        }
      } catch (error) {
        results.push(...fresh.map(title => ({ title, refreshed: false, error: error.message })));
      }
    } catch (error) {
      failAll(error.message);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  // In the order asked for
  const order = new Map(titles.map((title, i) => [title, i]));
  return results.sort((a, b) => order.get(a.title) - order.get(b.title));
}

// The export `xml` with only the pages whose titles are in `keep`
function onlyPages(xml, keep) {
  return xml.replace(/[ \t]*<page>[\s\S]*?<\/page>\s*/g, page => {
    const match = /<title>([\s\S]*?)<\/title>/.exec(page);
    return match && keep.has(decodeEntities(match[1])) ? page : '';
  });
}

// Files the re-import writes in the data folder, removed when it is done; any
// left by an app that stopped half-way are removed at its start
const REFRESH_FILE_PREFIX = 'sync-refresh-';

function removeLeftoverFiles(dataPath) {
  let names = [];
  try {
    names = fs.readdirSync(dataPath);
  } catch (error) {
    return;
  }
  for (const name of names) {
    if (name.startsWith(REFRESH_FILE_PREFIX) && name.endsWith('.xml')) {
      fs.rmSync(path.join(dataPath, name), { force: true });
    }
  }
}

// The outbox imports the pages of merged uploads through this
outbox.setRefresher(refreshFromSite);

module.exports = { importExportFile, refreshFromSite, importBusy, removeLeftoverFiles, REFRESH_FILE_PREFIX, checkSource, generatorVersion, transcludedTitles };
