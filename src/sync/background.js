// The work an import leaves for the background (see packages.js): pages are
// imported without updating their links (importDump.php --no-updates), so the
// user can read them at once; afterwards, while the wiki runs, in this order:
//
//   dependents     pages that use an imported template or module are marked
//                  as changed (page_touched), since importDump.php
//                  --no-updates does not: refreshLinks then does them too,
//                  and they show the template's new categories and links.
//                  The templates and modules are listed in `pending.templates`.
//   recentChanges  rebuildrecentchanges.php lists the imported revisions in
//                  the recent changes.
//   refreshLinks   refreshLinks.php fills the link tables (categories, "what
//                  links here", templates used) of every page whose links are
//                  older than its last change (--touched-only), in a few
//                  processes side by side, each over a range of page ids.
//   siteStats      initSiteStats.php counts the pages again; after the links,
//                  since a page counts as an article by its links.
//   searchIndex    rebuildtextindex.php rebuilds the search index.
//
// Until refreshLinks ends, pages show (each is parsed when first viewed), but
// category lists and "what links here" are incomplete.
//
// What is still to do is recorded in sync-state.json (`pending`), so work cut
// off by stopping the servers or closing the app goes on at the next start.
// refreshLinks then carries on where it stopped: the pages it finished are no
// longer older than their last change. The servers are never stopped under a
// running script: stopping them stops it first (serverManager.beforeStop).
//
// A script that fails is not run again until the servers are started again,
// or another import adds work: a failure that repeats must not keep the
// computer busy.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const serverManager = require('../server-manager');
const syncState = require('./state');

// Measured on a 4-core computer: four processes refresh about 8.5 pages a
// second, one about 1.4. One core is left for the wiki itself.
const MAX_REFRESH_PROCESSES = 4;

const PHASE_LABELS = {
  dependents: 'סימון הדפים שמשתמשים בתבניות שיובאו',
  recentChanges: 'בניית השינויים האחרונים (rebuildrecentchanges.php)',
  refreshLinks: 'עדכון הקישורים והקטגוריות (refreshLinks.php)',
  siteStats: 'עדכון מוני הדפים (initSiteStats.php)',
  searchIndex: 'בניית אינדקס החיפוש (rebuildtextindex.php)'
};

// Everything an import leaves to do, as recorded in `pending`
const ALL_PHASES = ['dependents', 'recentChanges', 'refreshLinks', 'siteStats', 'searchIndex'];
// Namespaces whose pages are transcluded: templates and Lua modules
const TRANSCLUDED_NAMESPACES = [10, 828];
// Titles per statement
const TOUCH_BATCH = 500;

// Emits 'change' when the work starts, moves to its next phase or ends
const events = new EventEmitter();

// The run in progress: { phase, children, stopping, promise }, else null
let current = null;
// Set when a script failed; cleared when the servers stop or an import adds work
let heldAfterFailure = false;
// Set while the servers are being stopped, so the work is not started again
// under them
let serversStopping = false;

function dataPath() {
  return serverManager.getPaths().dataPath;
}

function refreshProcessCount(cpus = os.cpus().length) {
  return Math.max(1, Math.min(MAX_REFRESH_PROCESSES, cpus - 1));
}

// Split the page ids 1..maxId into `count` ranges of about the same size:
// [[start, end], ...]
function pageRanges(maxId, count) {
  const ranges = [];
  const size = Math.ceil(maxId / count);
  for (let start = 1; start <= maxId; start += size) {
    ranges.push([start, Math.min(maxId, start + size - 1)]);
  }
  return ranges;
}

// What the page and the menu show: { phase, label, pending, lastError }
function getStatus() {
  const state = syncState.readState(dataPath());
  const phase = current ? current.phase : null;
  // What is pending, without the list of templates (it can be long, and the
  // page only needs to know that work is left)
  let pending = null;
  if (state.pending) {
    const { templates, ...rest } = state.pending;
    pending = rest;
  }
  return {
    phase,
    label: phase ? PHASE_LABELS[phase] : null,
    pending,
    lastError: state.lastBackgroundError
  };
}

function isRunning() {
  return current !== null;
}

// The background scripts run below normal priority, so that the PHP server
// that shows the wiki (which parses a page when it is first viewed after an
// import) is not slowed down by them
function lowerPriority(child) {
  try {
    if (child.pid) {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    }
  } catch (error) {
    console.error(`Could not lower the priority of a background script: ${error.message}`);
  }
}

async function runScript(job, script, args) {
  if (job.stopping) {
    throw Object.assign(new Error('stopped'), { stopped: true });
  }
  const { child, done } = serverManager.startMaintenance(script, args, { label: `${script}.php` });
  // Below the wiki's own server: reading the wiki comes first
  lowerPriority(child);
  job.children.add(child);
  try {
    return await done;
  } finally {
    job.children.delete(child);
  }
}

// The highest page id of the wiki, or 0 for a wiki without pages. sql.php
// adds the table prefix only to statements read from a file.
async function maxPageId(job) {
  const file = path.join(dataPath(), 'sync-max-page-id.sql');
  fs.writeFileSync(file, 'SELECT MAX(page_id) AS max_id FROM /*_*/page;\n');
  try {
    const output = await runScript(job, 'sql', ['--json', file]);
    const match = /"max_id"\s*:\s*"?(\d+)/.exec(output);
    return match ? Number(match[1]) : 0;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// Run `statements` (SQL, one per line, with /*_*/ for the table prefix) with
// sql.php, which adds the prefix only to statements read from a file
async function runSql(job, statements) {
  const file = path.join(dataPath(), 'sync-statements.sql');
  fs.writeFileSync(file, `${statements.join('\n')}\n`);
  try {
    return await runScript(job, 'sql', ['--json', file]);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// MediaWiki's timestamp of now: 20261202143000
function mediaWikiTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

// The statements that mark as changed every page using one of `templates`
// ([[namespace, title in the database's form], ...]). The titles go in as
// hexadecimal literals: no title can break the statement.
function touchStatements(templates, now = mediaWikiTimestamp()) {
  const statements = [];
  for (let at = 0; at < templates.length; at += TOUCH_BATCH) {
    const conditions = templates.slice(at, at + TOUCH_BATCH)
      .map(([ns, title]) => `(lt_namespace = ${Number(ns)} AND lt_title = X'${Buffer.from(title, 'utf8').toString('hex')}')`);
    statements.push(`UPDATE /*_*/page SET page_touched = '${now}' WHERE page_id IN ` +
      `(SELECT tl_from FROM /*_*/templatelinks JOIN /*_*/linktarget ON lt_id = tl_target_id WHERE ${conditions.join(' OR ')});`);
  }
  return statements;
}

async function touchDependents(job) {
  const { pending } = syncState.readState(dataPath());
  const templates = (pending && pending.templates) || [];
  if (templates.length > 0) {
    await runSql(job, touchStatements(templates));
  }
}

async function refreshLinks(job) {
  const maxId = await maxPageId(job);
  if (!maxId) {
    return;
  }
  const runs = pageRanges(maxId, refreshProcessCount()).map(([start, end]) =>
    runScript(job, 'refreshLinks', ['--touched-only', '-e', String(end), String(start)]));
  try {
    await Promise.all(runs);
  } catch (error) {
    // The others are stopped too; the next run goes on from where they are
    await Promise.all([...job.children].map(child => serverManager.terminate(child).catch(() => {})));
    await Promise.allSettled(runs);
    throw error;
  }
}

const PHASES = [
  ['dependents', touchDependents],
  ['recentChanges', job => runScript(job, 'rebuildrecentchanges', [])],
  ['refreshLinks', refreshLinks],
  ['siteStats', job => runScript(job, 'initSiteStats', ['--update'])],
  ['searchIndex', job => runScript(job, 'rebuildtextindex', [])]
];

async function run(job) {
  try {
    for (const [phase, work] of PHASES) {
      const { pending } = syncState.readState(dataPath());
      if (!pending || !pending[phase]) {
        continue;
      }
      job.phase = phase;
      events.emit('change');
      await work(job);
      syncState.updateState(dataPath(), state => {
        if (state.pending) {
          state.pending[phase] = false;
          if (phase === 'dependents') {
            state.pending.templates = [];
          }
        }
      });
    }
    syncState.updateState(dataPath(), state => {
      state.pending = null;
      state.lastBackgroundError = null;
    });
  } catch (error) {
    if (job.stopping) {
      return;
    }
    console.error(`Background sync work failed: ${error.message}`);
    // Not run again before the servers are: see the top of this file
    heldAfterFailure = true;
    syncState.updateState(dataPath(), state => {
      state.lastBackgroundError = { at: new Date().toISOString(), phase: job.phase, message: error.message };
    });
  }
}

// Start the work that is pending, unless it runs already, the servers do not
// run, or synchronisation is blocked. `afterImport`: an import just added work,
// so a failure before it does not hold it back.
function start({ afterImport = false } = {}) {
  if (afterImport) {
    heldAfterFailure = false;
  }
  if (current || heldAfterFailure || serversStopping) {
    return;
  }
  const status = serverManager.getStatus();
  if (!status.running || status.devMode || status.syncBlocked) {
    return;
  }
  if (!syncState.readState(dataPath()).pending) {
    return;
  }
  const job = { phase: null, children: new Set(), stopping: false, promise: null };
  current = job;
  job.promise = run(job).finally(() => {
    if (current === job) {
      current = null;
    }
    events.emit('change');
  });
}

// Stop the work in progress (its scripts are killed) and wait until it has
// stopped. What it did not finish stays pending.
async function stop() {
  const job = current;
  if (!job) {
    return;
  }
  job.stopping = true;
  await Promise.all([...job.children].map(child => serverManager.terminate(child).catch(error => {
    console.error(`Failed to stop a maintenance script: ${error.message}`);
  })));
  await job.promise;
}

// Whatever stops the servers stops the work first; once they run again, work
// held back by a failure may run again too
serverManager.beforeStop(async () => {
  serversStopping = true;
  heldAfterFailure = false;
  await stop();
});
serverManager.afterStop(() => {
  serversStopping = false;
});

module.exports = {
  events, start, stop, getStatus, isRunning, PHASE_LABELS, ALL_PHASES, TRANSCLUDED_NAMESPACES,
  _internal: { pageRanges, refreshProcessCount, touchStatements, mediaWikiTimestamp }
};
