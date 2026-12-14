// Stand-in for the PHP command-line program, used by the tests.
//
// Handles the four ways the app runs PHP:
//   php -r <code>                 inspection: prints version, SAPI and extensions
//   php [-c ini] .../install.php  MediaWiki installer: writes LocalSettings.php
//                                 and install-args.json into the current folder
//   php [-c ini] .../run.php update --quick  (or .../update.php --quick)
//                                 schema update: needs LocalSettings.php in the
//                                 current folder, sends one query to the database
//                                 on $HAMICHLOL_DB_PORT (so it shows in the fake
//                                 server's queries.log) and writes update-args.json
//   php [-c ini] .../run.php <script> ...  the maintenance scripts the sync
//                                 runs (importDump, initSiteStats,
//                                 rebuildrecentchanges, sql, refreshLinks,
//                                 rebuildtextindex): each appends
//                                 { script, args, dbPort, input } to
//                                 maintenance.log in the current folder (input:
//                                 what it read from its standard input);
//                                 sql prints a MAX(page_id) of
//                                 $FAKE_PHP_MAX_PAGE_ID (default 10; 'none':
//                                 NULL, a wiki without pages); the query of
//                                 outbox.js (known by its first line) is
//                                 answered from the wiki in $FAKE_PHP_WIKI;
//                                 edit saves what it read as a new revision
//                                 of the page (its last argument) there, by
//                                 the system user "Maintenance script"
//                                 (wiki.editChanges: the text saved gets
//                                 " (שונה)" added, as a transform would)
//   php [-c ini] -S host:port -t docroot
//                                 web server: answers every request with JSON
//                                 describing how it was started, but for the
//                                 local API's requests of outbox.js
//                                 (api.php: meta=siteinfo, the namespaces;
//                                 meta=tokens, the edit token of the
//                                 browser's session (a cookie set on the
//                                 first request), with siteinfo's
//                                 general.hamichlolresolve (the hooks of a
//                                 resolution: not with noResolveHooks);
//                                 prop=revisions with revids, a revision's text;
//                                 with titles, a page's current revision;
//                                 action=compare, a diff's table rows),
//                                 answered from the wiki in $FAKE_PHP_WIKI
//
// Behaviour switches (environment variables):
//   FAKE_PHP_VERSION, FAKE_PHP_SAPI, FAKE_PHP_EXTENSIONS (comma separated)
//   FAKE_PHP_INSTALL_FAILS   the installer prints an error and exits with 1
//   FAKE_PHP_SERVER_FAILS    the web server exits immediately
//   FAKE_PHP_UPDATE_FAILS    the schema update changes the database, then fails
//   FAKE_PHP_UPDATE_HANGS    the schema update changes the database, then waits
//                            until the database server goes away
//   FAKE_PHP_UPDATE_THEN_MKDIR  after a successful schema update, create this
//                            folder (e.g. to make a later file write fail)
//   FAKE_PHP_FAIL_SCRIPT     this maintenance script prints an error and exits with 1
//   FAKE_PHP_HANG_SCRIPT     this maintenance script logs its start, then runs
//                            until it is killed
//   FAKE_PHP_CONFLICT_SCREEN  'columns': a conflict on the first post of a resolution
//                            answers as TwoColConflict's screen (see the edit page)
//   FAKE_PHP_WIKI            a JSON file holding the wiki's pages and
//                            revisions, read at every request:
//                            { pages: [{ id, ns, title (as the database has it:
//                                underscores), latest }],
//                              revisions: [{ id, page, parent, timestamp
//                                (20261120100000), sha1 (default
//                                'sha1of<id>'), local (made here, not
//                                imported), comment, text }],
//                              failScan (sql.php fails the outbox's query),
//                              compareExtra (HTML added to every diff),
//                              scanLog (a file: each scan's first query
//                                appends how many rows it answered) }

const fs = require('fs');
const http = require('http');
const path = require('path');

const DEFAULT_EXTENSIONS = 'mysqli,ctype,dom,fileinfo,iconv,intl,json,mbstring,openssl,xml,xmlreader';

const args = process.argv.slice(2);
const valueAfter = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const installer = args.find(arg => path.basename(arg) === 'install.php');
const runner = args.findIndex(arg => path.basename(arg) === 'run.php');
const maintenanceScript = runner === -1 ? null : args[runner + 1];
const updater = args.find(arg => path.basename(arg) === 'update.php') || maintenanceScript === 'update';
const SYNC_SCRIPTS = ['importDump', 'initSiteStats', 'rebuildrecentchanges', 'sql', 'refreshLinks', 'rebuildtextindex', 'edit'];
// The first line of outbox.js's query (its SCAN_MARKER)
const OUTBOX_SCAN = '-- outbox: local edits';
const OUTBOX_CHAIN = '-- outbox: earlier local edits';
// The local wiki's namespaces, as MediaWiki names them in Hebrew
// The kinds of resolution the address after a save names (HamichlolSettings.php)
const RESOLVE_KINDS = ['overwrite', 'replace', 'columns'];
const NAMESPACES = { 0: '', 1: 'שיחה', 2: 'משתמש', 4: 'המכלול', 10: 'תבנית', 14: 'קטגוריה', 828: 'יחידה' };

function readWiki() {
  const file = process.env.FAKE_PHP_WIKI;
  return file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { pages: [], revisions: [] };
}

const hex = text => (text === null || text === undefined ? null : Buffer.from(text, 'utf8').toString('hex').toUpperCase());

// What sql.php --json prints for outbox.js's queries (every value a string,
// as MySQL's client gives them). The first ('top' rows): each page whose
// current revision was made here, but those the query leaves out (rev_id NOT
// IN); and the current revision of the pages it names ('page' rows). The
// second ('chain' rows): the revisions made here of the pages it names, from
// the given revision on.
function outboxRows(sql) {
  const wiki = readWiki();
  const pageOf = id => wiki.pages.find(page => page.id === id);
  const revisionOf = id => wiki.revisions.find(revision => revision.id === id);
  const sha1Of = revision => (revision ? revision.sha1 || `sha1of${revision.id}` : null);
  const row = (kind, revision, page) => {
    const parent = revisionOf(revision.parent);
    const local = kind !== 'page';
    return {
      kind,
      rev_id: String(revision.id),
      rev_parent_id: String(revision.parent || 0),
      rev_timestamp: revision.timestamp,
      sha1: sha1Of(revision),
      page_id: String(page.id),
      page_namespace: String(page.ns),
      title: hex(page.title),
      page_latest: String(page.latest),
      summary: local ? hex(revision.comment || '') : null,
      parent_timestamp: local && parent ? parent.timestamp : null,
      parent_sha1: local && parent ? sha1Of(parent) : null,
      parent_local: local ? (parent && parent.local ? '1' : '0') : null,
      is_local: revision.local ? '1' : '0'
    };
  };
  const rows = [];
  if (sql.startsWith(OUTBOX_CHAIN)) {
    const asked = [...sql.matchAll(/r\.rev_page = (\d+) AND r\.rev_id >= (\d+)/g)].map(match => [Number(match[1]), Number(match[2])]);
    for (const revision of wiki.revisions) {
      const page = pageOf(revision.page);
      if (revision.local && page && asked.some(([id, from]) => id === page.id && revision.id >= from)) {
        rows.push(row('chain', revision, page));
      }
    }
    return { wiki, rows };
  }
  const skipped = /rev_id NOT IN \(([\d, ]+)\)/.exec(sql);
  const skip = skipped ? skipped[1].split(',').map(Number) : [];
  for (const page of wiki.pages) {
    const revision = revisionOf(page.latest);
    if (revision && revision.local && !skip.includes(revision.id)) {
      rows.push(row('top', revision, page));
    }
  }
  const asked = /page_id IN \(([\d, ]+)\)/.exec(sql);
  for (const id of asked ? asked[1].split(',').map(Number) : []) {
    const page = pageOf(id);
    if (page) {
      rows.push(row('page', revisionOf(page.latest), page));
    }
  }
  if (wiki.scanLog) {
    fs.appendFileSync(wiki.scanLog, `${JSON.stringify({ rows: rows.length })}\n`);
  }
  return { wiki, rows };
}

// The local API's answers outbox.js asks for, or null for any other request
// The session of a request (the cookie of the web server), and the edit
// token of that session, as MediaWiki's: hexadecimal digits and "+\\"
const SESSION_COOKIE = 'fakewiki_session';
function sessionOf(request) {
  const found = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9a-f]{32})`).exec(request.headers.cookie || '');
  return found ? found[1] : null;
}
const tokenOf = session => `${session}+\\`;

function localApi(url, session) {
  if (url.pathname !== '/api.php') {
    return null;
  }
  const params = url.searchParams;
  const wiki = readWiki();
  const names = { ...NAMESPACES, ...(wiki.namespaces || {}) };
  const meta = String(params.get('meta') || '').split('|');
  if (meta.includes('tokens')) {
    // The session's edit token, and whether the hooks of a resolution are there
    return {
      batchcomplete: true,
      query: { tokens: { csrftoken: tokenOf(session) }, ...(meta.includes('siteinfo') ? { general: { sitename: 'Test Wiki', ...(wiki.noResolveHooks ? {} : { hamichlolresolve: 3 }) } } : {}) }
    };
  }
  if (params.get('meta') === 'siteinfo') {
    return { batchcomplete: true, query: { namespaces: Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { id: Number(id), name }])) } };
  }
  if (params.get('action') === 'compare') {
    // As MediaWiki's TableDiffFormatter writes rows (a line diff, simplified),
    // and whatever the wiki file adds (compareExtra)
    const text = id => (wiki.revisions.find(entry => entry.id === Number(id)) || {}).text;
    const from = text(params.get('fromrev'));
    const to = text(params.get('torev'));
    if (from === undefined || to === undefined) {
      return { errors: [{ code: 'nosuchrevid', text: 'There is no revision with that ID.' }] };
    }
    if (from === to) {
      // MediaWiki gives no rows for two revisions of the same text
      return { compare: { fromrevid: Number(params.get('fromrev')), torevid: Number(params.get('torev')), body: '' } };
    }
    const escape = line => line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const [before, after] = [from.split('\n'), to.split('\n')];
    const rows = ['<tr><td colspan="2" class="diff-lineno">שורה 1:</td><td colspan="2" class="diff-lineno">שורה 1:</td></tr>'];
    for (const line of before.filter(entry => !after.includes(entry))) {
      rows.push(`<tr><td class="diff-marker" data-marker="−"></td><td class="diff-deletedline diff-side-deleted"><div><del class="diffchange diffchange-inline">${escape(line)}</del></div></td><td colspan="2" class="diff-empty diff-side-added"></td></tr>`);
    }
    for (const line of after.filter(entry => !before.includes(entry))) {
      rows.push(`<tr><td colspan="2" class="diff-empty diff-side-deleted"></td><td class="diff-marker" data-marker="+"></td><td class="diff-addedline diff-side-added"><div><ins class="diffchange diffchange-inline">${escape(line)}</ins></div></td></tr>`);
    }
    return { compare: { fromrevid: Number(params.get('fromrev')), torevid: Number(params.get('torev')), body: rows.join('\n') + (wiki.compareExtra || '') } };
  }
  if (params.get('prop') === 'revisions' && params.get('titles')) {
    // The current revision of a page, by its title: ids, time, SHA-1
    // (hexadecimal, of the text)
    // With rvstart and rvend: the page's revisions of that time
    const wanted = params.get('titles');
    const page = wiki.pages.find(entry => fullTitle(names, entry) === wanted);
    const revision = page && wiki.revisions.find(entry => entry.id === page.latest);
    if (!revision) {
      return { batchcomplete: true, query: { pages: [{ ns: 0, title: wanted, missing: true }] } };
    }
    const iso = entry => entry.timestamp.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6Z');
    const describe = entry => ({
      revid: entry.id,
      parentid: entry.parent || 0,
      timestamp: iso(entry),
      sha1: require('crypto').createHash('sha1').update(entry.text || '', 'utf8').digest('hex'),
      user: entry.user || (entry.local ? 'WikiAdmin' : 'imported>עורך באתר')
    });
    const revisions = params.get('rvstart')
      ? wiki.revisions.filter(entry => entry.page === page.id && iso(entry) <= params.get('rvstart') && iso(entry) >= params.get('rvend')).sort((a, b) => b.id - a.id)
      : [revision];
    return { batchcomplete: true, query: { pages: [{ pageid: page.id, ns: page.ns, title: wanted, revisions: revisions.map(describe) }] } };
  }
  if (params.get('prop') === 'revisions' && params.get('revids')) {
    const id = Number(params.get('revids'));
    const revision = wiki.revisions.find(entry => entry.id === id);
    const page = revision && wiki.pages.find(entry => entry.id === revision.page);
    if (!page) {
      return { batchcomplete: true, query: { badrevids: { [id]: { revid: id, missing: true } } } };
    }
    const title = `${names[page.ns] ? `${names[page.ns]}:` : ''}${page.title.replace(/_/g, ' ')}`;
    const timestamp = revision.timestamp.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6Z');
    return {
      batchcomplete: true,
      query: { pages: [{ pageid: page.id, ns: page.ns, title, revisions: [{ revid: id, parentid: revision.parent || 0, timestamp, slots: { main: { contentmodel: 'wikitext', contentformat: 'text/x-wiki', content: revision.text || '' } } }] }] }
    };
  }
  return null;
}

const sha1Base36 = text => BigInt(`0x${require('crypto').createHash('sha1').update(text, 'utf8').digest('hex')}`).toString(36).padStart(31, '0');
const fullTitle = (names, page) => `${names[page.ns] ? `${names[page.ns]}:` : ''}${page.title.replace(/_/g, ' ')}`;

// edit.php's arguments, read as MediaWiki's maintenance scripts read them:
// options (those that take a value, the next argument), until "--", after
// which everything is an argument; an unknown option is an error
function editArguments(scriptArgs) {
  const withValue = ['summary', 'user', 'slot'];
  const flags = ['minor', 'bot', 'autosummary', 'no-rc', 'nocreate', 'createonly', 'parse-title'];
  const options = {};
  const positional = [];
  for (let at = 0; at < scriptArgs.length; at++) {
    const arg = scriptArgs[at];
    if (arg === '--') {
      positional.push(...scriptArgs.slice(at + 1));
      break;
    }
    if (arg.startsWith('-')) {
      const name = arg.replace(/^--?/, '');
      if (withValue.includes(name)) {
        options[name] = scriptArgs[++at];
      } else if (flags.includes(name)) {
        options[name] = true;
      } else {
        console.error(`edit.php: unknown option ${arg}`);
        process.exit(1);
      }
      continue;
    }
    positional.push(arg);
  }
  return { options, positional };
}

// What edit.php does to the wiki in $FAKE_PHP_WIKI: the text it read becomes
// the page's new current revision, by the system user
function editInWiki(title, text, summary) {
  const file = process.env.FAKE_PHP_WIKI;
  const wiki = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = { ...NAMESPACES, ...(wiki.namespaces || {}) };
  const page = wiki.pages.find(entry => fullTitle(names, entry) === title);
  if (!page) {
    console.error('Page does not exist');
    process.exit(1);
  }
  const saved = wiki.editChanges ? `${text} (שונה)` : text;
  const id = Math.max(0, ...wiki.revisions.map(revision => revision.id)) + 1;
  const timestamp = new Date().toISOString().replace(/[-:TZ]|\.\d+/g, '');
  wiki.revisions.push({ id, page: page.id, parent: page.latest, timestamp, local: false, user: 'Maintenance script', sha1: sha1Base36(saved), comment: summary, text: saved });
  page.latest = id;
  fs.writeFileSync(file, JSON.stringify(wiki));
}

// What a save from the edit page does to the wiki in $FAKE_PHP_WIKI: the
// text becomes the page's new current revision, made here
// Returns the revision made, or null
// The current revision of `title` in the wiki in $FAKE_PHP_WIKI, or null
function latestInWiki(title) {
  const file = process.env.FAKE_PHP_WIKI;
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  const wiki = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = { ...NAMESPACES, ...(wiki.namespaces || {}) };
  const page = wiki.pages.find(entry => fullTitle(names, entry) === title.replace(/_/g, ' '));
  return page ? page.latest : null;
}

function saveInWiki(title, text, summary) {
  const file = process.env.FAKE_PHP_WIKI;
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  const wiki = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = { ...NAMESPACES, ...(wiki.namespaces || {}) };
  const page = wiki.pages.find(entry => fullTitle(names, entry) === title.replace(/_/g, ' '));
  if (!page) {
    return null;
  }
  const id = Math.max(0, ...wiki.revisions.map(revision => revision.id)) + 1;
  const timestamp = new Date().toISOString().replace(/[-:TZ]|\.\d+/g, '');
  wiki.revisions.push({ id, page: page.id, parent: page.latest, timestamp, local: true, user: 'WikiAdmin', comment: summary, text });
  page.latest = id;
  fs.writeFileSync(file, JSON.stringify(wiki));
  return id;
}

// What importDump.php does to the wiki in $FAKE_PHP_WIKI, if there is one:
// each page of the export (its last revision) becomes a revision of the
// page of that title (a new page if there is none), not made here, and the
// page's current revision if it is newer than the current one. As
// importDump.php, a revision it has already (by SHA-1 and time) is skipped.
function importIntoWiki(xml) {
  const file = process.env.FAKE_PHP_WIKI;
  if (!file || !fs.existsSync(file)) {
    return;
  }
  const wiki = JSON.parse(fs.readFileSync(file, 'utf8'));
  const unescape = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const field = (text, name) => {
    const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(text);
    return match ? unescape(match[1]) : null;
  };
  for (const [, page] of xml.matchAll(/<page>([\s\S]*?)<\/page>/g)) {
    const ns = Number(field(page, 'ns') || 0);
    const fullTitle = field(page, 'title');
    const title = (ns === 0 ? fullTitle : fullTitle.slice(fullTitle.indexOf(':') + 1)).replace(/ /g, '_');
    const timestamp = field(page, 'timestamp').replace(/[-:TZ]/g, '');
    const sha1 = field(page, 'sha1');
    let target = wiki.pages.find(candidate => candidate.ns === ns && candidate.title === title);
    if (target && wiki.revisions.some(revision => revision.page === target.id && revision.timestamp === timestamp && revision.sha1 === sha1)) {
      continue;
    }
    const id = Math.max(0, ...wiki.revisions.map(revision => revision.id)) + 1;
    if (!target) {
      target = { id: Math.max(0, ...wiki.pages.map(candidate => candidate.id)) + 1, ns, title, latest: id };
      wiki.pages.push(target);
    }
    const latest = wiki.revisions.find(revision => revision.id === target.latest);
    // As ImportableOldRevisionImporter: the parent is the page's newest
    // revision by time (then id) not after the imported one, and the import
    // is the page's current revision when it is not older than the current
    // one (equal times included)
    const previous = wiki.revisions.filter(revision => revision.page === target.id && revision.timestamp <= timestamp)
      .sort((a, b) => (a.timestamp === b.timestamp ? b.id - a.id : a.timestamp < b.timestamp ? 1 : -1))[0];
    wiki.revisions.push({ id, page: target.id, parent: previous ? previous.id : 0, timestamp, local: false, sha1, text: field(page, 'text') });
    if (!latest || latest.timestamp <= timestamp) {
      target.latest = id;
    }
  }
  fs.writeFileSync(file, JSON.stringify(wiki));
}

function runSyncScript(script, scriptArgs) {
  const chunks = [];
  const finish = () => {
    const lastArg = scriptArgs[scriptArgs.length - 1];
    const entry = {
      script,
      pid: process.pid,
      args: scriptArgs,
      // The statements sql.php runs from a file
      file: script === 'sql' && lastArg && fs.existsSync(lastArg) ? fs.readFileSync(lastArg, 'utf8') : null,
      dbPort: process.env.HAMICHLOL_DB_PORT || null,
      input: chunks.length ? Buffer.concat(chunks).toString('utf8') : null
    };
    fs.appendFileSync('maintenance.log', `${JSON.stringify(entry)}\n`);
    if (script === 'importDump' && entry.input && process.env.FAKE_PHP_FAIL_SCRIPT !== script) {
      importIntoWiki(entry.input);
    }
    if (script === 'edit' && process.env.FAKE_PHP_FAIL_SCRIPT !== script) {
      const { options, positional } = editArguments(scriptArgs);
      if (positional.length !== 1) {
        console.error(`edit.php: expected one title, got ${JSON.stringify(positional)}`);
        process.exit(1);
      }
      editInWiki(positional[0], entry.input || '', options.summary || '');
    }
    if (process.env.FAKE_PHP_HANG_SCRIPT === script) {
      setInterval(() => {}, 1000);
      return;
    }
    if (process.env.FAKE_PHP_FAIL_SCRIPT === script) {
      console.log(`Fake ${script}: working`);
      console.error(`Fake ${script} error: something broke`);
      process.exit(1);
    }
    if (script === 'sql' && entry.file && (entry.file.startsWith(OUTBOX_SCAN) || entry.file.startsWith(OUTBOX_CHAIN))) {
      const { wiki, rows } = outboxRows(entry.file);
      if (wiki.failScan) {
        console.error('Fake sql error: Table \'mw_actor\' is broken');
        process.exit(1);
      }
      const print = () => {
        // As PHP may: a notice before the result
        console.log('PHP Deprecated:  something old in Fake.php on line 1');
        // And a warning on the other stream: [ and ] that are not the result's
        console.error('PHP Warning:  Undefined array key [0] in Fake.php on line 2');
        console.log(JSON.stringify(rows, null, 4));
      };
      // A slow scan: the wiki as it was when it began, after a while
      if (wiki.scanDelayMs && entry.file.startsWith(OUTBOX_SCAN)) {
        setTimeout(print, wiki.scanDelayMs);
      } else {
        print();
      }
    } else if (script === 'sql') {
      const max = process.env.FAKE_PHP_MAX_PAGE_ID || '10';
      console.log(JSON.stringify([{ max_id: max === 'none' ? null : max }], null, 4));
    } else {
      console.log('Done!');
    }
  };
  if (script === 'importDump' || script === 'edit') {
    process.stdin.on('data', chunk => chunks.push(chunk));
    process.stdin.on('end', finish);
  } else {
    finish();
  }
}

if (args[0] === '-r') {
  console.log(JSON.stringify({
    version: process.env.FAKE_PHP_VERSION || '8.3.6',
    sapi: process.env.FAKE_PHP_SAPI || 'cli',
    extensions: (process.env.FAKE_PHP_EXTENSIONS || DEFAULT_EXTENSIONS).split(',').filter(Boolean)
  }));
} else if (installer) {
  fs.writeFileSync('install-args.json', JSON.stringify(args));
  if (process.env.FAKE_PHP_INSTALL_FAILS) {
    console.log('Fake installer: checking the environment');
    console.error('Fake installer error: database refused the connection');
    process.exit(1);
  }
  const dbServer = args.find(arg => arg.startsWith('--dbserver=')).split('=')[1];
  const server = args.find(arg => arg.startsWith('--server=')).split('=')[1];
  // Like install.php: --lang sets the wiki's language (English by default)
  const lang = (args.find(arg => arg.startsWith('--lang=')) || '--lang=en').split('=')[1];
  fs.writeFileSync('LocalSettings.php', [
    '<?php',
    '$wgSitename = "Fake";',
    `$wgServer = "${server}";`,
    '$wgDBtype = "mysql";',
    `$wgDBserver = "${dbServer}";`,
    `$wgLanguageCode = "${lang}";`,
    ''
  ].join('\n'));
} else if (updater) {
  fs.writeFileSync('update-args.json', JSON.stringify({ args, dbPort: process.env.HAMICHLOL_DB_PORT || null }));
  if (!fs.existsSync('LocalSettings.php')) {
    console.error('A copy of your installation\'s LocalSettings.php must exist');
    process.exit(1);
  }
  const mysql = require('mysql2');
  const connection = mysql.createConnection({ host: '127.0.0.1', port: Number(process.env.HAMICHLOL_DB_PORT), user: 'root' });
  connection.query('ALTER TABLE fake_update', error => {
    if (error) {
      console.error(`Fake updater: ${error.message}`);
      process.exit(1);
    }
    if (process.env.FAKE_PHP_UPDATE_HANGS) {
      // Like update.php, it gives up once the database server is gone
      connection.on('error', () => process.exit(1));
      connection.on('end', () => process.exit(1));
      setInterval(() => connection.ping(), 200);
      return;
    }
    connection.destroy();
    console.log('MediaWiki fake Updater');
    if (process.env.FAKE_PHP_UPDATE_FAILS) {
      console.error('Fake updater error: table mw_fake is broken');
      process.exit(1);
    }
    if (process.env.FAKE_PHP_UPDATE_THEN_MKDIR) {
      fs.mkdirSync(process.env.FAKE_PHP_UPDATE_THEN_MKDIR, { recursive: true });
    }
    console.log('Done.');
  });
} else if (SYNC_SCRIPTS.includes(maintenanceScript)) {
  runSyncScript(maintenanceScript, args.slice(runner + 2));
} else if (args.includes('-S')) {
  if (process.env.FAKE_PHP_SERVER_FAILS) {
    process.exit(1);
  }
  const [host, port] = valueAfter('-S').split(':');
  const escapeHtml = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
  http.createServer((request, response) => {
    const address = new URL(request.url, 'http://127.0.0.1');
    // The edit page, as a submitted form shows it (a minimal stand-in for
    // MediaWiki's): the text in its box, the fields it came with, and its two
    // save buttons on a form of a resolution. A save (no "show changes", the
    // edit token, not the first post of a resolution, which MediaWiki answers
    // with its conflict screen or the merge held back) puts the text on top of
    // the page as a revision made here, and redirects to the page; with
    // the one-time code, the revision and the kind of the form, in the parameter
    // of "save and upload" or of "save" (HamichlolSettings.php). The first post on a revision that is
    // not the page's current one is a conflict, which the fake never merges
    // (as a wiki without diff3): answered as the hooks answer in place of
    // MediaWiki's conflict screen (the kind "replace", editRevId the current
    // revision, the user's text in the box), or, with
    // FAKE_PHP_CONFLICT_SCREEN=columns, with the kind of TwoColConflict's screen
    // (not its rows). Otherwise the form comes back as it was posted (as the
    // merge held back). Not as MediaWiki: no differences are drawn, and a later
    // save is never a conflict. For the tests, the form says which editRevId
    // was posted (data-posted-edit-rev-id)
    if (request.method === 'POST' && address.pathname === '/index.php' && address.searchParams.get('action') === 'submit') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const form = new URLSearchParams(body);
        const title = address.searchParams.get('title');
        const nonce = /^[0-9a-f]{32}$/.test(form.get('hamichlolNonce') || '') ? form.get('hamichlolNonce') : null;
        const session = sessionOf(request);
        if (!form.has('wpDiff') && !form.has('wpPreview') && session && form.get('wpEditToken') === tokenOf(session) && !form.has('hamichlolResolveFirst')) {
          // Line ends as MediaWiki keeps them (a browser sends \r\n)
          const saved = saveInWiki(title, (form.get('wpTextbox1') || '').replace(/\r\n/g, '\n'), form.get('wpSummary') || '');
          const kind = RESOLVE_KINDS.includes(form.get('hamichlolResolve')) ? form.get('hamichlolResolve') : 'merge';
          const param = form.has('hamichlolUpload') ? 'hamichlolUploaded' : 'hamichlolSaved';
          const uploaded = form.has('hamichlolResolve') && nonce ? `&${param}=${nonce}${saved ? `.${saved}` : ''}-${kind}` : '';
          // An absolute address, as MediaWiki's
          response.writeHead(302, { Location: `http://${request.headers.host}/index.php?${new URLSearchParams({ title })}${uploaded}` });
          response.end();
          return;
        }
        const hidden = (name, value) => (value === null || value === undefined ? '' : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">\n`);
        const latest = latestInWiki(title);
        const conflict = form.has('hamichlolResolveFirst') && latest !== null && String(latest) !== form.get('editRevId');
        const kind = conflict ? (process.env.FAKE_PHP_CONFLICT_SCREEN === 'columns' ? 'columns' : 'replace') : form.get('hamichlolResolve');
        const editRevId = conflict ? String(latest) : form.get('editRevId');
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(`<!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="utf-8"><title>עריכת הדף "${escapeHtml(title)}"</title></head>
<body style="font-family: Arial; padding: 16px"><h1>עריכת הדף "${escapeHtml(title)}"</h1>
<form id="editform" method="post" action="/index.php?title=${encodeURIComponent(title)}&amp;action=submit" data-posted-edit-rev-id="${escapeHtml(form.get('editRevId') || '')}">
${hidden('editRevId', editRevId)}${hidden('wpEditToken', session ? tokenOf(session) : '+\\')}${hidden('wpUnicodeCheck', form.get('wpUnicodeCheck'))}${hidden('hamichlolResolve', kind)}${hidden('hamichlolNonce', nonce)}<input name="wpSummary" value="${escapeHtml(form.get('wpSummary'))}">
<textarea id="wpTextbox1" name="wpTextbox1" rows="10" cols="60">${escapeHtml(form.get('wpTextbox1'))}</textarea>
<input type="submit" id="wpSave" name="wpSave" value="שמירה">
${form.has('hamichlolResolve') ? '<input type="submit" id="hamichlolUpload" name="hamichlolUpload" value="שמירה והעלאה לאתר">' : ''}
<input type="hidden" name="wpUltimateParam" value="1"></form>
<script>
// As MediaWiki's editWarning: once the text was changed, leaving asks (until the form is sent)
document.getElementById('wpTextbox1').addEventListener('input', () => {
  window.onbeforeunload = event => { event.preventDefault(); event.returnValue = ''; return ''; };
});
document.getElementById('editform').addEventListener('submit', () => { window.onbeforeunload = null; });
</script></body></html>`);
      });
      return;
    }
    // The pre-save transform (action=parse&onlypst, sent as a form): the text
    // without trailing blanks, and a signature for ~~~~, as MediaWiki's
    if (request.method === 'POST' && address.pathname === '/api.php') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const form = new URLSearchParams(body);
        response.setHeader('Content-Type', 'application/json');
        if (form.get('action') !== 'parse' || form.get('onlypst') !== '1') {
          response.end(JSON.stringify({ errors: [{ code: 'badrequest', text: 'Not handled by the fake' }] }));
          return;
        }
        // The model: the one asked for, or the title's (a module, in
        // namespace 828, is Lua, which has no transform)
        const model = form.get('contentmodel') || (/^יחידה:/.test(form.get('title')) ? 'Scribunto' : 'wikitext');
        const text = model !== 'wikitext' ? form.get('text') : form.get('text').replace(/\s+$/, '').replace(/~~~~/g, '[[משתמש:127.0.0.1|127.0.0.1]]');
        response.end(JSON.stringify({ parse: { title: form.get('title'), text } }));
      });
      return;
    }
    // A page served as JavaScript (action=raw), as MediaWiki serves
    // MediaWiki:*.js: what a page's script could register as a service worker
    if (request.method === 'GET' && address.searchParams.get('action') === 'raw' && address.searchParams.get('ctype') === 'text/javascript') {
      response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      response.end("self.addEventListener('fetch', () => {});\n");
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    let session = sessionOf(request);
    if (!session) {
      session = require('crypto').randomBytes(16).toString('hex');
      response.setHeader('Set-Cookie', `${SESSION_COOKIE}=${session}; Path=/; HttpOnly`);
    }
    const answer = localApi(new URL(request.url, 'http://127.0.0.1'), session);
    if (answer) {
      response.end(JSON.stringify(answer));
      return;
    }
    response.end(JSON.stringify({
      dbPort: process.env.HAMICHLOL_DB_PORT || null,
      docroot: valueAfter('-t'),
      ini: valueAfter('-c'),
      args,
      cwd: process.cwd(),
      url: request.url
    }));
  }).listen(Number(port), host);
}
