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
const { readExport } = require('./export-reader');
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
  const run = importQueue.then(() => runImport(file, options));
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
// the apihighlimits right)
const TITLES_PER_REQUEST = 50;

// Import the current revision of the pages `titles` from the site again, as
// the logged-in user: after an upload the site merged with a change made
// there, so that the local page is the site's (see outbox.upload). The site's
// own export (action=query&export, the XML of Special:Export: siteinfo with
// <base> and <generator>, and <sha1> for each revision), through the same
// import as a file the user chose: the scans around it, the record of the
// revisions, the cache, the background work. Only those pages, at their
// current revision: not the templates they use. Rejects (Hebrew) when it
// cannot be done now, or the site cannot give the pages.
async function refreshFromSite(titles) {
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
  const wanted = [...new Set(titles.filter(title => typeof title === 'string' && title))];
  if (wanted.length === 0) {
    throw new Error('לא נבחרו דפים לייבא');
  }
  const { dataPath } = serverManager.getPaths();
  for (let start = 0; start < wanted.length; start += TITLES_PER_REQUEST) {
    const batch = wanted.slice(start, start + TITLES_PER_REQUEST);
    // As the user: the site's answers to the logged-in app pass where
    // anonymous ones may be challenged (Cloudflare)
    const answer = await account.apiGet({ action: 'query', titles: batch.join('|'), export: '1' });
    const xml = answer.query && answer.query.export;
    if (typeof xml !== 'string' || !xml.includes('<page>')) {
      throw new Error('האתר לא החזיר את הדף');
    }
    const file = path.join(dataPath, `sync-refresh-${crypto.randomBytes(6).toString('hex')}.xml`);
    fs.writeFileSync(file, xml);
    try {
      await importExportFile(file);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
}

// The outbox imports the pages of merged uploads through this
outbox.setRefresher(refreshFromSite);

module.exports = { importExportFile, refreshFromSite, checkSource, generatorVersion, transcludedTitles };
