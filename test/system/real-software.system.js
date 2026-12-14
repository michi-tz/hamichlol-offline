// The whole application flow against the real PHP, MariaDB/MySQL and MediaWiki
// installed on this computer. Nothing is faked and nothing is downloaded.
//
// Not part of `npm test`:
//   npm run test:system
//
// The suite is skipped when suitable software is not installed, unless
// HAMICHLOL_SYSTEM_TESTS_REQUIRED is set (as in CI): then it fails. On Ubuntu:
//   sudo apt install php-cli php-mysql php-intl php-mbstring php-xml mariadb-server
// MediaWiki must be of the branch in src/versions.js, which distributions do
// not package: extract the release and point HAMICHLOL_MEDIAWIKI_DIR at it.
// The system's own database service is not used or touched, and does not need
// to be running: the app starts its own server process on its own data folder.

const { describe, it, before, after } = require('mocha');
const { expect } = require('chai');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { makeTempDir, removeDir, isAlive, waitFor, readJson, setEnv, skipUnlessRequired } = require('../helpers');
const systemTools = require('../../src/system-tools');
const serverManager = require('../../src/server-manager');
const wikiSettings = require('../../src/wiki-settings');

const { setDataPath, getPaths, getStatus, downloadServers, installMediaWiki, startServers, stopServers } = serverManager;

// A tiny page that needs each of the main extensions the app enables
const FIXTURE = {
  module: ['יחידה:בדיקת מערכת', [
    'local p = {}',
    'function p.hello( frame )',
    "\treturn 'שלום ' .. frame.args[1] .. ' ' .. mw.ustring.len( 'אבג' )",
    'end',
    'return p',
    ''
  ].join('\n')],
  styles: ['תבנית:בדיקת מערכת/סגנון.css', '.hamichlol-system-test { color: #123456; }'],
  page: ['בדיקת מערכת', [
    '{{#invoke:בדיקת מערכת|hello|עולם}}',
    '{{#תנאי:כן|פונקציית-תנאי}} {{#expr: 6 * 7}}',
    'טקסט<ref>הערת בדיקה</ref>',
    '<templatestyles src="תבנית:בדיקת מערכת/סגנון.css"/><span class="hamichlol-system-test">מעוצב</span>',
    '<math>\\sqrt{x^2}</math>',
    '<references/>',
    ''
  ].join('\n')]
};

// The SHA-1 of a revision's text, as exports carry it (in base 36). importDump
// compares it to tell a revision it already has.
const sha1Base36 = text => BigInt(`0x${crypto.createHash('sha1').update(text).digest('hex')}`).toString(36).padStart(31, '0');

const CONFIG = {
  dbName: 'hamichlol_test',
  dbUser: 'hamichlol_user',
  // Characters that break naive shell or SQL quoting
  dbPassword: `p' w"x;\\ $(id) \`id\` %s`,
  wikiName: 'המכלול אופליין - בדיקה',
  adminUser: 'WikiAdmin',
  adminPassword: 'correct horse battery staple'
};

describe('Real installed software', function() {
  this.timeout(300000);

  let dataDir;
  let restoreEnv;
  let ports;

  // What a failed page said, and what MediaWiki logged about it, so a failure
  // in CI explains itself.
  function describeFailure(html) {
    const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const logs = [];
    const cacheDir = path.join(getPaths().mediaWikiPath, 'cache');
    for (const name of fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []) {
      if (name.endsWith('.log')) {
        logs.push(`${name}: ${fs.readFileSync(path.join(cacheDir, name), 'utf8').slice(-6000)}`);
      }
    }
    return [`page: ${text.slice(-400)}`, ...logs].join('\n');
  }

  const api = async query => (await fetch(`http://127.0.0.1:${ports.phpPort}/api.php?format=json&${query}`)).json();

  before(async function() {
    restoreEnv = setEnv({ DEV_MODE: 'false', HAMICHLOL_USE_SYSTEM: undefined });
    systemTools.resetCache();

    const found = {
      PHP: systemTools.findSystemPhp(),
      'MariaDB/MySQL': systemTools.findSystemDatabase(),
      MediaWiki: systemTools.findSystemMediaWiki()
    };
    const missing = Object.entries(found)
      .filter(([, tool]) => !tool || !tool.usable)
      .map(([name, tool]) => `${name}${tool ? ` (${tool.reason})` : ''}`);
    if (missing.length > 0) {
      restoreEnv();
      restoreEnv = null;
      skipUnlessRequired(this, `not installed or not suitable: ${missing.join(', ')}`);
    }
    console.log(`    PHP ${found.PHP.version}, ${found['MariaDB/MySQL'].flavor} ${found['MariaDB/MySQL'].version}, MediaWiki ${found.MediaWiki.version}`);

    dataDir = makeTempDir('system');
    setDataPath(dataDir);
  });

  after(async function() {
    await stopServers();
    if (restoreEnv) {
      restoreEnv();
    }
    process.env.DEV_MODE = 'true';
    removeDir(dataDir);
  });

  it('should report everything as installed on the computer', function() {
    const { tools, downloaded } = getStatus();

    expect(downloaded).to.be.false;
    expect(tools.php.source).to.equal('system');
    expect(tools.database.source).to.equal('system');
    expect(tools.mediawiki.source).to.equal('system');
  });

  it('should set up without downloading anything', async function() {
    await downloadServers();

    const paths = getPaths();
    expect(getStatus()).to.include({ downloaded: true, installed: false });
    expect(fs.readdirSync(paths.serverPath)).to.deep.equal([]);
    expect(fs.existsSync(path.join(paths.dbDataDir, 'mysql'))).to.be.true;
    expect(fs.existsSync(path.join(paths.mediaWikiPath, 'index.php'))).to.be.true;
    expect(fs.existsSync(path.join(paths.mediaWikiPath, 'includes', 'Defines.php'))).to.be.true;
    expect(fs.existsSync(paths.localSettings)).to.be.false;
  });

  it('should leave the installed MediaWiki as it was', function() {
    const source = systemTools.findSystemMediaWiki().dir;
    // Our copy is independent: no link back into the original
    const entries = fs.readdirSync(getPaths().mediaWikiPath);
    for (const entry of entries) {
      expect(fs.lstatSync(path.join(getPaths().mediaWikiPath, entry)).isSymbolicLink(), entry).to.be.false;
    }
    expect(fs.existsSync(path.join(source, 'index.php'))).to.be.true;
  });

  it('should install MediaWiki with awkward passwords and a Hebrew site name', async function() {
    await installMediaWiki(CONFIG);

    const settings = fs.readFileSync(getPaths().localSettings, 'utf8');
    expect(settings).to.include('$wgServer = WebRequest::detectServer();');
    expect(settings).to.include("getenv( 'HAMICHLOL_DB_PORT' )");
    expect(settings).to.include(CONFIG.wikiName);
    expect(getStatus()).to.include({ installed: true, running: false });
    // The database started for the installer is not left running
    expect(fs.existsSync(getPaths().runStateFile)).to.be.false;
  });

  it('should start both servers and serve the wiki', async function() {
    ports = await startServers();

    const response = await fetch(`http://127.0.0.1:${ports.phpPort}/index.php`);
    const html = await response.text();
    expect(response.status, describeFailure(html)).to.equal(200);
    expect(html).to.include(CONFIG.wikiName);
    expect(getStatus()).to.include({ running: true, phpPort: ports.phpPort, mysqlPort: ports.mysqlPort });
  });

  it('should keep MediaWiki\'s cache inside the app\'s own folder', function() {
    // Distribution packages default to /var/cache/mediawiki, which only the
    // web server's user may write to
    const cache = fs.readdirSync(path.join(getPaths().mediaWikiPath, 'cache'));
    expect(cache.some(name => name.startsWith('l10n_cache')), cache.join(', ')).to.be.true;
  });

  it('should answer API requests with the configured site', async function() {
    const { query } = await api('action=query&meta=siteinfo&siprop=general');

    expect(query.general.sitename).to.equal(CONFIG.wikiName);
    expect(query.general.dbtype).to.equal('mysql');
    // New wikis are Hebrew
    expect(query.general.lang).to.equal('he');
    // The address is detected from the request, not fixed at install time
    expect(query.general.server).to.equal(`http://127.0.0.1:${ports.phpPort}`);
  });

  // MariaDB 11.6 and later turn innodb_snapshot_isolation on by default:
  // then a transaction that read a row, and writes it after another
  // connection changed it, fails with error 1020 ("Record has changed since
  // last read"), which MediaWiki takes for a failed query (HTTP 500). The app
  // starts the server with it off. Shown here on a row of the wiki's page
  // table, from two connections: as the wiki's request and the background
  // work after an import would
  it('should start the database without snapshot isolation, so a save never fails on a row changed meanwhile', function() {
    const script = path.join(dataDir, 'snapshot-isolation.php');
    fs.writeFileSync(script, `<?php
mysqli_report( MYSQLI_REPORT_OFF );
$connect = function () {
  return new mysqli( '127.0.0.1', getenv( 'T_USER' ), getenv( 'T_PASSWORD' ), getenv( 'T_DB' ), (int)getenv( 'T_PORT' ) );
};
$a = $connect();
$b = $connect();
$global = $a->query( 'SELECT @@GLOBAL.innodb_snapshot_isolation' );
$result = [ 'server' => $global ? (int)$global->fetch_row()[0] : null ];
$page = (int)$a->query( 'SELECT MIN(page_id) FROM mw_page' )->fetch_row()[0];
// A write of the same value changes nothing: every write here is new
$stamp = 20260101000000;
foreach ( [ 'asStarted' => null, 'on' => 1 ] as $name => $value ) {
  if ( $value !== null ) {
    $a->query( "SET SESSION innodb_snapshot_isolation = $value" );
  }
  $a->query( 'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ' );
  $a->begin_transaction();
  $a->query( "SELECT page_touched FROM mw_page WHERE page_id = $page" )->fetch_row();
  $stamp += 2;
  $b->query( "UPDATE mw_page SET page_touched = '" . ( $stamp - 1 ) . "' WHERE page_id = $page" );
  $done = $a->query( "UPDATE mw_page SET page_touched = '$stamp' WHERE page_id = $page" );
  $result[$name] = $done ? 0 : $a->errno;
  $a->rollback();
}
echo json_encode( $result );
`);
    const { phpExe, phpIni } = getPaths();
    const [php, ini] = fs.existsSync(phpExe) && fs.existsSync(phpIni) ? [phpExe, ['-c', phpIni]] : [systemTools.findSystemPhp().exe, []];
    const output = execFileSync(php, [...ini, script], {
      env: { ...process.env, T_USER: CONFIG.dbUser, T_PASSWORD: CONFIG.dbPassword, T_DB: CONFIG.dbName, T_PORT: String(ports.mysqlPort) }
    }).toString();
    const result = JSON.parse(output.slice(output.indexOf('{')));
    // Off as the app starts it; on, the write fails (on a server that has the setting)
    expect(result).to.deep.equal({ server: 0, asStarted: 0, on: 1020 });
  });

  it('should enable the bundled extensions and the site\'s namespaces', async function() {
    const { query } = await api('action=query&meta=siteinfo&siprop=general|namespaces|namespacealiases|extensions&formatversion=2');

    const extensions = query.extensions.map(extension => extension.name);
    for (const name of ['ParserFunctions', 'Scribunto', 'Cite', 'TemplateStyles', 'Math', 'TemplateData', 'VisualEditor']) {
      expect(extensions, name).to.include(name);
    }
    expect(extensions).to.not.include('Echo');
    expect(query.namespaces['4'].name).to.equal('המכלול');
    expect(query.namespaces['4000'].name).to.equal('פורטל');
    // The project namespace's name from the installation still works
    expect(query.namespacealiases).to.deep.include({ id: 4, alias: CONFIG.wikiName });
    expect(query.general.timezone).to.equal('Asia/Jerusalem');
  });

  it('should render a Lua module, a parser function, a reference, a style sheet and a formula', async function() {
    const mediaWikiPath = getPaths().mediaWikiPath;
    for (const [title, text] of Object.values(FIXTURE)) {
      execFileSync(systemTools.findSystemPhp().exe, [path.join(mediaWikiPath, 'maintenance', 'run.php'), 'edit', '--user', CONFIG.adminUser, title], {
        cwd: mediaWikiPath,
        input: text,
        env: { ...process.env, HAMICHLOL_DB_PORT: String(ports.mysqlPort) }
      });
    }

    const { parse } = await api(`action=parse&prop=text|categories&formatversion=2&page=${encodeURIComponent(FIXTURE.page[0])}`);
    const html = parse.text;

    expect(html, 'Lua').to.include('שלום עולם 3');
    expect(html, 'ParserFunctions').to.include('פונקציית-תנאי').and.to.include('42');
    expect(html, 'Cite').to.match(/<sup [^>]*class="reference"/).and.to.match(/<ol class="references">[\s\S]*הערת בדיקה/);
    expect(html, 'TemplateStyles').to.match(/<style data-mw-deduplicate="TemplateStyles:r\d+">[^<]*\.hamichlol-system-test\{color:#123456\}/);
    expect(html, 'Math').to.include('<math xmlns="http://www.w3.org/1998/Math/MathML"').and.to.include('<msqrt>');
    expect(html).to.not.match(/class="[^"]*\b(error|scribunto-error)\b/);
    expect(html).to.not.include('{{#');
    // No tracking category of a failed script, style sheet or formula
    expect(parse.categories).to.deep.equal([]);
  });

  it('should have created the administrator account', async function() {
    const { query } = await api(`action=query&list=users&usprop=groups&ususers=${encodeURIComponent(CONFIG.adminUser)}`);

    expect(query.users[0].name).to.equal(CONFIG.adminUser);
    expect(query.users[0].groups).to.include('sysop');
  });

  it('should let the administrator log in with the chosen password', async function() {
    const base = `http://127.0.0.1:${ports.phpPort}/api.php`;
    const tokenResponse = await fetch(`${base}?format=json&action=query&meta=tokens&type=login`);
    const cookies = tokenResponse.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');
    const { logintoken } = (await tokenResponse.json()).query.tokens;

    const login = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookies },
      body: new URLSearchParams({
        format: 'json',
        action: 'clientlogin',
        username: CONFIG.adminUser,
        password: CONFIG.adminPassword,
        logintoken,
        loginreturnurl: `http://127.0.0.1:${ports.phpPort}/`
      })
    });

    expect((await login.json()).clientlogin).to.include({ status: 'PASS', username: CONFIG.adminUser });
  });

  it('should import an export of the site, and fill its links and search index in the background', async function() {
    const syncPackages = require('../../src/sync/packages');
    const syncBackground = require('../../src/sync/background');
    const syncState = require('../../src/sync/state');
    const version = getStatus().tools.mediawiki.version;
    const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const page = (title, ns, id, revId, text) => `  <page>
    <title>${escape(title)}</title>
    <ns>${ns}</ns>
    <id>${id}</id>
    <revision>
      <id>${revId}</id>
      <timestamp>2026-11-20T10:00:00Z</timestamp>
      <contributor><username>עורך באתר</username><id>77</id></contributor>
      <comment>יובא לבדיקה</comment>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text xml:space="preserve">${escape(text)}</text>
      <sha1>${sha1Base36(text)}</sha1>
    </revision>
  </page>
`;
    const xml = `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <dbname>hamichlol_main-mw_</dbname>
    <base>https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99</base>
    <generator>MediaWiki ${version}</generator>
    <case>first-letter</case>
  </siteinfo>
${page('תבנית:בדיקת ייבוא', 10, 5001, 90001, 'תבנית-מיובאת {{{1}}}')}${page('ערך מיובא', 0, 5002, 90002, 'צפרדעון {{בדיקת ייבוא|פרמטר}} [[קטגוריה:ייבוא בדיקה]]')}</mediawiki>
`;
    const file = path.join(dataDir, 'ייצוא מהאתר.xml');
    fs.writeFileSync(file, xml);

    const result = await syncPackages.importExportFile(file);
    expect(result).to.include({ pages: 2, added: 2 });
    // With the export's SHA-1, which tells the revision apart in the wiki
    expect(syncState.readPages(dataDir)['ערך מיובא']).to.deep.equal({ rev: 90002, timestamp: '2026-11-20T10:00:00Z', sha1: sha1Base36('צפרדעון {{בדיקת ייבוא|פרמטר}} [[קטגוריה:ייבוא בדיקה]]') });

    // Readable at once, the template included
    const { parse } = await api(`action=parse&prop=text&formatversion=2&page=${encodeURIComponent('ערך מיובא')}`);
    expect(parse.text).to.include('תבנית-מיובאת פרמטר');

    expect(await waitFor(() => !syncBackground.isRunning(), 240000), 'background work').to.be.true;
    const { pending, lastBackgroundError } = syncState.readState(dataDir);
    expect(lastBackgroundError, JSON.stringify(lastBackgroundError)).to.be.null;
    expect(pending).to.be.null;

    const members = await api(`action=query&list=categorymembers&cmtitle=${encodeURIComponent('קטגוריה:ייבוא בדיקה')}`);
    expect(members.query.categorymembers.map(member => member.title)).to.deep.equal(['ערך מיובא']);
    const used = await api(`action=query&prop=templates&titles=${encodeURIComponent('ערך מיובא')}`);
    expect(Object.values(used.query.pages)[0].templates.map(template => template.title)).to.include('תבנית:בדיקת ייבוא');
    // In the text, as Special:Search looks (the API's default looks elsewhere).
    // MySQL's index spells every Hebrew letter in 6 characters, and drops words
    // longer than 84: a word of more than 14 letters cannot be found.
    const search = await api(`action=query&list=search&srwhat=text&srsearch=${encodeURIComponent('צפרדעון')}`);
    expect(search.query.search.map(hit => hit.title)).to.include('ערך מיובא');
    // Never attributed to a local user
    const revisions = await api(`action=query&prop=revisions&rvprop=user&titles=${encodeURIComponent('ערך מיובא')}`);
    expect(Object.values(revisions.query.pages)[0].revisions[0].user).to.match(/^imported>/);
  });

  // The history of a page, oldest first: [{ user, content }]
  async function history(title) {
    const { query } = await api(`action=query&prop=revisions&rvprop=user|content&rvslots=main&formatversion=2&rvlimit=50&rvdir=newer&titles=${encodeURIComponent(title)}`);
    return query.pages[0].revisions.map(revision => ({ user: revision.user, content: revision.slots.main.content }));
  }

  it('should skip pages already imported at the same revision', async function() {
    const syncPackages = require('../../src/sync/packages');
    const before = await history('ערך מיובא');
    const result = await syncPackages.importExportFile(path.join(dataDir, 'ייצוא מהאתר.xml'));
    expect(result).to.include({ pages: 2, added: 0, updated: 0 });
    expect(await history('ערך מיובא')).to.deep.equal(before);
  });

  it('should give a page the categories of a template imported again without it', async function() {
    const syncPackages = require('../../src/sync/packages');
    const syncBackground = require('../../src/sync/background');
    const syncState = require('../../src/sync/state');
    const version = getStatus().tools.mediawiki.version;
    const text = 'תבנית-מיובאת {{{1}}} [[קטגוריה:מתבנית מעודכנת]]';
    // Only the template, in a newer revision that adds a category
    const file = path.join(dataDir, 'תבנית בלבד.xml');
    fs.writeFileSync(file, `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <base>https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99</base>
    <generator>MediaWiki ${version}</generator>
  </siteinfo>
  <page>
    <title>תבנית:בדיקת ייבוא</title>
    <ns>10</ns>
    <id>5001</id>
    <revision>
      <id>90010</id>
      <timestamp>2026-11-22T10:00:00Z</timestamp>
      <contributor><username>עורך באתר</username><id>77</id></contributor>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text xml:space="preserve">${text}</text>
      <sha1>${sha1Base36(text)}</sha1>
    </revision>
  </page>
</mediawiki>
`);

    await syncPackages.importExportFile(file);
    expect(await waitFor(() => !syncBackground.isRunning(), 240000), 'background work').to.be.true;
    expect(syncState.readState(dataDir).lastBackgroundError).to.be.null;

    // The page that uses it was not imported again, and still has the category
    const members = await api(`action=query&list=categorymembers&cmtitle=${encodeURIComponent('קטגוריה:מתבנית מעודכנת')}`);
    expect(members.query.categorymembers.map(member => member.title)).to.include('ערך מיובא');
  });

  it('should keep a local edit current when an older revision of the site is imported after it', async function() {
    const syncPackages = require('../../src/sync/packages');
    const mediaWikiPath = getPaths().mediaWikiPath;
    execFileSync(systemTools.findSystemPhp().exe, [path.join(mediaWikiPath, 'maintenance', 'run.php'), 'edit', '--user', CONFIG.adminUser, 'ערך מיובא'], {
      cwd: mediaWikiPath,
      input: 'עריכה מקומית',
      env: { ...process.env, HAMICHLOL_DB_PORT: String(ports.mysqlPort) }
    });
    // A newer revision of the site, made before the local edit
    const file = path.join(dataDir, 'ייצוא מאוחר יותר.xml');
    fs.writeFileSync(file, fs.readFileSync(path.join(dataDir, 'ייצוא מהאתר.xml'), 'utf8')
      .replace('<id>90002</id>', '<id>90005</id>')
      .replace(/<timestamp>2026-11-20T10:00:00Z<\/timestamp>(?=[\s\S]*?צפרדעון)/, '<timestamp>2026-11-21T10:00:00Z</timestamp>')
      .replace('צפרדעון {{', 'צפרדעון מעודכן {{')
      .replace(sha1Base36('צפרדעון {{בדיקת ייבוא|פרמטר}} [[קטגוריה:ייבוא בדיקה]]'),
        sha1Base36('צפרדעון מעודכן {{בדיקת ייבוא|פרמטר}} [[קטגוריה:ייבוא בדיקה]]')));

    await syncPackages.importExportFile(file);

    const revisions = await history('ערך מיובא');
    expect(revisions.map(revision => revision.content)).to.have.lengthOf(3);
    expect(revisions[revisions.length - 1]).to.deep.equal({ user: CONFIG.adminUser, content: 'עריכה מקומית' });
    expect(revisions[1].content).to.include('צפרדעון מעודכן');
    expect(await waitFor(() => !require('../../src/sync/background').isRunning(), 240000)).to.be.true;
  });

  // The local edits waiting to be uploaded (src/sync/outbox.js), found in the
  // real database: the import above found the local edit before it started,
  // on the revision of the site it was made on, and marked the conflict the
  // import made (another revision of the site, older than the edit)
  it('should find the local edits, with their bases, and mark the conflicts imports make', async function() {
    const outbox = require('../../src/sync/outbox');
    const localWiki = require('../../src/sync/local-wiki');
    const syncPackages = require('../../src/sync/packages');
    const syncBackground = require('../../src/sync/background');
    const version = getStatus().tools.mediawiki.version;
    const entries = () => require('../../src/sync/state').readOutbox(dataDir).entries;

    // How importDump.php --no-local-users wrote the site's author, and how
    // MediaWiki wrote the local edit's
    const connection = await require('mysql2/promise').createConnection({ host: '127.0.0.1', port: ports.mysqlPort, user: 'root', database: CONFIG.dbName });
    let actors;
    try {
      [actors] = await connection.query(
        'SELECT r.rev_id, CAST(a.actor_name AS CHAR) AS name, a.actor_user FROM mw_revision r JOIN mw_actor a ON a.actor_id = r.rev_actor ' +
        'JOIN mw_page p ON p.page_id = r.rev_page WHERE p.page_namespace = 0 AND p.page_title = ? ORDER BY r.rev_timestamp', ['ערך_מיובא']);
    } finally {
      await connection.end();
    }
    expect(actors.map(actor => [actor.name, actor.actor_user === null])).to.deep.equal([
      ['imported>עורך באתר', true], ['imported>עורך באתר', true], [CONFIG.adminUser, false]
    ]);

    const edited = entries()['ערך מיובא'];
    expect(edited).to.deep.include({
      localRev: actors[2].rev_id,
      base: { rev: 90002, timestamp: '2026-11-20T10:00:00Z' },
      baseUnknown: false,
      status: 'conflict',
      conflict: 'siteRevisionImported'
    });
    expect((await localWiki.revisionText(edited.localRev)).text).to.equal('עריכה מקומית');
    // Pages written here: new pages; the main page the installer wrote is not the user's
    expect(entries()['בדיקת מערכת']).to.deep.include({ base: null, status: 'pending' });
    expect(entries()).to.not.have.property('עמוד ראשי');
    expect(entries()).to.not.have.property('Main Page');

    // An anonymous edit of the local wiki (by its address, 127.0.0.1), on the
    // template the site's export brought, with a summary
    const base = `http://127.0.0.1:${ports.phpPort}/api.php`;
    const { query } = await api('action=query&meta=tokens&type=csrf');
    const answer = await (await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ format: 'json', action: 'edit', title: 'תבנית:בדיקת ייבוא', text: 'תבנית מקומית {{{1}}}', summary: 'תקציר מקומי', token: query.tokens.csrftoken })
    })).json();
    expect(answer.edit, JSON.stringify(answer)).to.include({ result: 'Success' });
    await outbox.scan();
    expect(entries()['תבנית:בדיקת ייבוא']).to.deep.include({
      ns: 10,
      localRev: answer.edit.newrevid,
      summary: 'תקציר מקומי',
      base: { rev: 90010, timestamp: '2026-11-22T10:00:00Z' },
      status: 'pending'
    });
    // The screen's diff: the real wiki's own compare of the base and the edit,
    // in the table rows and classes the screen's sanitizer keeps; a new page
    // shows its whole text
    const described = await outbox.describeEdit('תבנית:בדיקת ייבוא');
    expect(described.kind).to.equal('diff');
    expect(described.baseLocalRev).to.equal(entries()['תבנית:בדיקת ייבוא'].baseLocalRev).and.to.be.a('number');
    expect(described.html).to.match(/<td[^>]*class="[^"]*diff-deletedline/).and.to.match(/<td[^>]*class="[^"]*diff-addedline/);
    expect(described.html, described.html).to.include('מקומית');
    const classes = [...described.html.matchAll(/class="([^"]*)"/g)].flatMap(match => match[1].split(/\s+/)).filter(Boolean);
    expect(classes.filter(name => !/^(diff|diffchange)[a-z-]*$/.test(name)), described.html).to.deep.equal([]);
    expect(await outbox.describeEdit('בדיקת מערכת')).to.deep.include({ kind: 'new' });
    // An imported page no one edited here is not listed
    expect(Object.keys(entries())).to.have.members(['ערך מיובא', 'בדיקת מערכת', 'יחידה:בדיקת מערכת', 'תבנית:בדיקת מערכת/סגנון.css', 'תבנית:בדיקת ייבוא']);

    // A revision of the site newer than the local edit: it shows instead, and
    // the edit is a conflict
    const text = 'תבנית מהאתר, אחרי העריכה {{{1}}}';
    const file = path.join(dataDir, 'תבנית חדשה יותר.xml');
    fs.writeFileSync(file, `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <base>https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99</base>
    <generator>MediaWiki ${version}</generator>
  </siteinfo>
  <page>
    <title>תבנית:בדיקת ייבוא</title>
    <ns>10</ns>
    <id>5001</id>
    <revision>
      <id>90030</id>
      <timestamp>2030-01-01T10:00:00Z</timestamp>
      <contributor><username>עורך באתר</username><id>77</id></contributor>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text xml:space="preserve">${text}</text>
      <sha1>${sha1Base36(text)}</sha1>
    </revision>
  </page>
</mediawiki>
`);
    await syncPackages.importExportFile(file);
    expect(entries()['תבנית:בדיקת ייבוא']).to.deep.include({
      localRev: answer.edit.newrevid,
      base: { rev: 90010, timestamp: '2026-11-22T10:00:00Z' },
      status: 'conflict',
      conflict: 'newerImported'
    });
    const current = await api(`action=query&prop=revisions&rvprop=content&rvslots=main&formatversion=2&titles=${encodeURIComponent('תבנית:בדיקת ייבוא')}`);
    expect(current.query.pages[0].revisions[0].slots.main.content).to.equal(text);
    expect(await waitFor(() => !syncBackground.isRunning(), 240000)).to.be.true;
  });

  // A page imported again from the site after an upload the site merged
  // (packages.refreshFromSite, a form sent as the user): the site's answer is the real action API's
  // export, here the local wiki's own (formatversion 2, query.export), of a
  // page under another title, and with the site's address
  it('should import a page again from the action API\'s export', async function() {
    const account = require('../../src/sync/account');
    const syncPackages = require('../../src/sync/packages');
    const syncState = require('../../src/sync/state');
    const asked = [];
    const original = account.apiPost;
    account.apiPost = async params => {
      asked.push(params);
      const answer = await api(new URLSearchParams({ formatversion: '2', ...params, titles: 'תבנית:בדיקת ייבוא' }).toString());
      answer.query.export = answer.query.export
        .replace(/<base>[^<]*<\/base>/, '<base>https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99</base>')
        .replace('<title>תבנית:בדיקת ייבוא</title>', '<title>תבנית:רענון מהאתר</title>');
      return answer;
    };
    try {
      const [result] = await syncPackages.refreshFromSite([{ title: 'תבנית:רענון מהאתר', minRev: null }]);
      expect(result).to.include({ title: 'תבנית:רענון מהאתר', refreshed: true });
      expect(result.revision.timestamp).to.equal('2030-01-01T10:00:00Z');
    } finally {
      account.apiPost = original;
    }
    expect(asked).to.deep.equal([{ action: 'query', titles: 'תבנית:רענון מהאתר', export: '1' }]);
    const current = await api(`action=query&prop=revisions&rvprop=content|ids&rvslots=main&formatversion=2&titles=${encodeURIComponent('תבנית:רענון מהאתר')}`);
    expect(current.query.pages[0].revisions[0].slots.main.content).to.equal('תבנית מהאתר, אחרי העריכה {{{1}}}');
    // Recorded as the export has it, with the revision's SHA-1
    const record = syncState.readPages(dataDir)['תבנית:רענון מהאתר'];
    expect(record).to.include({ timestamp: '2030-01-01T10:00:00Z' });
    expect(record.sha1).to.match(/^[0-9a-z]{31}$/);
    expect(fs.readdirSync(dataDir).filter(name => name.startsWith('sync-refresh-'))).to.deep.equal([]);
    expect(await waitFor(() => !require('../../src/sync/background').isRunning(), 240000)).to.be.true;
  });

  // The scan's queries on what the real wiki holds: many local revisions of
  // a page, an edit by a system user, revisions imported from the site's
  // anonymous authors (127.0.0.1 among them), a move and a move back, a
  // deletion and an undeletion, and an upload in the middle of a chain
  it('should find the local edits in a wiki of many revisions, moves and deletions', async function() {
    const outbox = require('../../src/sync/outbox');
    const syncState = require('../../src/sync/state');
    const syncPackages = require('../../src/sync/packages');
    const syncBackground = require('../../src/sync/background');
    const localWiki = require('../../src/sync/local-wiki');
    const version = getStatus().tools.mediawiki.version;
    const mediaWikiPath = getPaths().mediaWikiPath;
    const entries = () => syncState.readOutbox(dataDir).entries;
    const maintenance = (args, input = '') => execFileSync(systemTools.findSystemPhp().exe, [path.join(mediaWikiPath, 'maintenance', 'run.php'), ...args], {
      cwd: mediaWikiPath,
      input,
      env: { ...process.env, HAMICHLOL_DB_PORT: String(ports.mysqlPort) }
    }).toString();
    const latest = async title => (await api(`action=query&prop=revisions&rvprop=ids|user&formatversion=2&titles=${encodeURIComponent(title)}`)).query.pages[0];

    const page = (title, id, revId, contributor, text) => `  <page>
    <title>${title}</title>
    <ns>0</ns>
    <id>${id}</id>
    <revision>
      <id>${revId}</id>
      <timestamp>2026-11-25T10:00:00Z</timestamp>
      <contributor>${contributor}</contributor>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text xml:space="preserve">${text}</text>
      <sha1>${sha1Base36(text)}</sha1>
    </revision>
  </page>
`;
    const editor = '<username>עורך באתר</username><id>77</id>';
    const file = path.join(dataDir, 'ייצוא שני.xml');
    fs.writeFileSync(file, `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <base>https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99</base>
    <generator>MediaWiki ${version}</generator>
  </siteinfo>
${page('עריכות רבות', 6001, 90040, editor, 'בסיס')}${page('עוגן באמצע', 6002, 90041, editor, 'בסיס')}${page('עריכת מערכת', 6003, 90042, editor, 'בסיס')}${page('ערך מכתובת', 6004, 90043, '<ip>10.1.2.3</ip>', 'מאלמוני')}${page('ערך מכתובת מקומית', 6005, 90044, '<ip>127.0.0.1</ip>', 'מאלמוני')}</mediawiki>
`);
    await syncPackages.importExportFile(file);
    expect(await waitFor(() => !syncBackground.isRunning(), 240000), 'background work').to.be.true;
    // The site's anonymous authors keep their addresses, 127.0.0.1 too: as
    // the local wiki's anonymous users. Imported all the same (by time and SHA-1).
    expect((await latest('ערך מכתובת')).revisions[0].user).to.equal('10.1.2.3');
    expect((await latest('ערך מכתובת מקומית')).revisions[0].user).to.equal('127.0.0.1');
    expect(entries()).to.not.have.property('ערך מכתובת');
    expect(entries()).to.not.have.property('ערך מכתובת מקומית');

    // 160 local edits of one page, 10 of another, and one by a system user
    // (MediaWiki's mark, not its name, tells it apart)
    const services = 'use MediaWiki\\MediaWikiServices; use MediaWiki\\Title\\Title; use MediaWiki\\Revision\\SlotRecord; use MediaWiki\\Content\\WikitextContent; use MediaWiki\\CommentStore\\CommentStoreComment;';
    const edits = (user, title, count) => `$u = ${user}; for ($i = 1; $i <= ${count}; $i++) { $p = MediaWikiServices::getInstance()->getWikiPageFactory()->newFromTitle(Title::newFromText('${title}')); ` +
      `$up = $p->newPageUpdater($u); $up->setContent(SlotRecord::MAIN, new WikitextContent("גרסה מקומית $i")); $up->saveRevision(CommentStoreComment::newUnsavedComment("עריכה $i")); if (!$up->wasSuccessful()) { echo "FAILED\\n"; } }`;
    const admin = `MediaWikiServices::getInstance()->getUserFactory()->newFromName('${CONFIG.adminUser}')`;
    // (eval.php runs each line apart: each with its own `use`)
    const output = maintenance(['eval'], [
      edits(admin, 'עריכות רבות', 160),
      edits(admin, 'עוגן באמצע', 10),
      edits("\\MediaWiki\\User\\User::newSystemUser('Hamichlol system test', ['steal' => true])", 'עריכת מערכת', 1)
    ].map(line => `${services} ${line}\n`).join(''));
    expect(output).to.not.include('FAILED');
    const many = await latest('עריכות רבות');
    expect(many.revisions[0].user).to.equal(CONFIG.adminUser);
    expect((await latest('עריכת מערכת')).revisions[0].user).to.equal('Hamichlol system test');

    // The 5th local edit of the second page was uploaded (as the site's 95005)
    const { query } = await api(`action=query&prop=revisions&rvprop=ids&rvlimit=20&rvdir=newer&formatversion=2&titles=${encodeURIComponent('עוגן באמצע')}`);
    const chain = query.pages[0].revisions.map(revision => revision.revid);
    expect(chain).to.have.lengthOf(11);
    const outboxFile = syncState.readOutbox(dataDir);
    outboxFile.anchors['עוגן באמצע'] = { localRev: chain[5], siteRev: 95005, siteTimestamp: '2026-11-26T10:00:00Z' };
    syncState.writeOutbox(dataDir, outboxFile);

    await outbox.scan();

    expect(entries()['עריכות רבות']).to.deep.include({
      localRev: many.revisions[0].revid,
      base: { rev: 90040, timestamp: '2026-11-25T10:00:00Z' },
      status: 'pending',
      conflict: null
    });
    expect((await localWiki.revisionText(entries()['עריכות רבות'].localRev)).text).to.equal('גרסה מקומית 160');
    expect(entries()['עוגן באמצע']).to.deep.include({ localRev: chain[10], base: { rev: 95005, timestamp: '2026-11-26T10:00:00Z' }, status: 'pending' });
    expect(syncState.readPages(dataDir)['עוגן באמצע']).to.include({ rev: 95005 });
    expect(entries()).to.not.have.property('עריכת מערכת');
    expect(entries()).to.not.have.property('ערך מכתובת מקומית');
    // Seen again: still so
    await outbox.scan();
    expect(entries()['עריכות רבות']).to.deep.include({ base: { rev: 90040, timestamp: '2026-11-25T10:00:00Z' }, status: 'pending' });

    // Moved, leaving a redirect: the edit is kept, not uploadable
    const moves = path.join(dataDir, 'moves.txt');
    fs.writeFileSync(moves, 'עריכות רבות|עריכות רבות (הועבר)\n');
    maintenance(['moveBatch', '-u', CONFIG.adminUser, moves]);
    await outbox.scan();
    expect(entries()['עריכות רבות']).to.deep.include({ pageState: 'pageReplaced', base: { rev: 90040, timestamp: '2026-11-25T10:00:00Z' } });
    expect(outbox.getStatus().entries.find(entry => entry.title === 'עריכות רבות').conflictMessage).to.equal(outbox.CONFLICTS.pageReplaced);
    // And moved back over the redirect
    fs.writeFileSync(moves, 'עריכות רבות (הועבר)|עריכות רבות\n');
    maintenance(['moveBatch', '-u', CONFIG.adminUser, moves]);
    expect((await latest('עריכות רבות')).pageid).to.equal(many.pageid);
    await outbox.scan();
    expect(entries()['עריכות רבות']).to.deep.include({ pageId: many.pageid, pageState: null, status: 'pending', base: { rev: 90040, timestamp: '2026-11-25T10:00:00Z' } });

    // Deleted, and undeleted
    const deletions = path.join(dataDir, 'deletions.txt');
    fs.writeFileSync(deletions, 'עוגן באמצע\n');
    maintenance(['deleteBatch', '-u', CONFIG.adminUser, deletions]);
    await outbox.scan();
    expect(entries()['עוגן באמצע']).to.deep.include({ pageState: 'pageGone', base: { rev: 95005, timestamp: '2026-11-26T10:00:00Z' } });
    maintenance(['undelete', '-u', CONFIG.adminUser, 'עוגן באמצע']);
    await outbox.scan();
    expect(entries()['עוגן באמצע']).to.deep.include({ pageState: null, status: 'pending', base: { rev: 95005, timestamp: '2026-11-26T10:00:00Z' } });
  });

  // What the upload counts on in the site's edit API (outbox.js), against the
  // real MediaWiki: an edit sent with baserevid alone (no basetimestamp), its
  // merge with a revision saved since (MediaWiki runs the external diff3,
  // $wgDiff3), its conflicts, a null edit, and the revision ids of the answer
  it('should merge, refuse or skip an edit sent with its base revision alone, as the upload expects', async function() {
    const base = `http://127.0.0.1:${ports.phpPort}/api.php`;
    const jar = new Map();
    const send = async (params, method = 'POST') => {
      const body = new URLSearchParams({ format: 'json', formatversion: '2', ...params });
      const response = await fetch(method === 'GET' ? `${base}?${body}` : base, {
        method,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') },
        body: method === 'GET' ? undefined : body
      });
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const at = pair.indexOf('=');
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return response.json();
    };
    const { logintoken } = (await send({ action: 'query', meta: 'tokens', type: 'login' }, 'GET')).query.tokens;
    const login = await send({ action: 'clientlogin', username: CONFIG.adminUser, password: CONFIG.adminPassword, logintoken, loginreturnurl: `http://127.0.0.1:${ports.phpPort}/` });
    expect(login.clientlogin.status).to.equal('PASS');
    const { csrftoken } = (await send({ action: 'query', meta: 'tokens' }, 'GET')).query.tokens;
    const title = 'בדיקת העלאה';
    const edit = params => send({ action: 'edit', title, token: csrftoken, nocreate: '1', ...params });
    const revisionOf = async revid => (await send({ action: 'query', prop: 'revisions', revids: String(revid), rvprop: 'ids|sha1|content', rvslots: 'main' }, 'GET')).query.pages[0].revisions[0];
    const sha1Hex = text => crypto.createHash('sha1').update(text).digest('hex');
    const LINES = ['שורה א', 'שורה ב', 'שורה ג', 'שורה ד', 'שורה ה'];
    const lines = (...changes) => LINES.map((line, i) => changes[i] || line).join('\n');

    const created = (await send({ action: 'edit', title, token: csrftoken, createonly: '1', text: lines() })).edit;
    expect(created).to.include({ result: 'Success', new: true, oldrevid: 0 });
    const first = created.newrevid;
    expect(await revisionOf(first)).to.include({ revid: first, parentid: 0 });
    // A change since, by the same account: not taken for "my own" (that needs
    // a basetimestamp), so it is merged with, not overwritten
    const second = (await edit({ text: lines(null, null, null, null, 'שורה ה באתר') })).edit.newrevid;

    // Changes a line apart: merged; the answer's oldrevid is the revision
    // the save was made on, newrevid's parent too
    const merged = (await edit({ text: lines('שורה א מקומית'), baserevid: String(first) })).edit;
    expect(merged).to.include({ result: 'Success', oldrevid: second });
    expect(merged).to.not.have.property('nochange');
    const saved = await revisionOf(merged.newrevid);
    const mergedText = lines('שורה א מקומית', null, null, null, 'שורה ה באתר');
    expect(saved.slots.main.content).to.equal(mergedText);
    expect(saved).to.include({ parentid: second, sha1: sha1Hex(mergedText) });

    // Changes to the same line, or to adjacent lines: diff3 makes them one
    // block, a conflict
    for (const text of [lines(null, null, null, null, 'שורה ה מקומית'), lines(null, null, null, 'שורה ד מקומית')]) {
      const answer = await edit({ text, baserevid: String(first) });
      expect(answer.error && answer.error.code, text).to.equal('editconflict');
    }

    // The page's own text again: nothing saved, nochange, with the current
    // revision (as on its base)
    const unchanged = (await edit({ text: mergedText, baserevid: String(merged.newrevid) })).edit;
    expect(unchanged).to.include({ result: 'Success', nochange: true });
    // ...and from an older base, when the merge comes to the current text
    const same = (await edit({ text: lines('שורה א מקומית'), baserevid: String(first) })).edit;
    expect(same).to.include({ result: 'Success', nochange: true });
    const latest = (await send({ action: 'query', prop: 'revisions', titles: title, rvprop: 'ids' }, 'GET')).query.pages[0].revisions[0];
    expect(latest.revid).to.equal(merged.newrevid);
  });

  // A conflict resolved in the local wiki's own edit page (8 December 2026),
  // the whole loop without the site: an import stands for the site. The base
  // imported, a local edit on it (a conflict, as the site would answer), a
  // newer revision of the site imported over it; then the edit page sent as
  // main.js sends it (resolveFromScreen), saved from the form that comes back,
  // and the scan takes the result for a new edit on the imported revision.
  // With changes that overlap (the conflict screen), changes a line apart
  // (merged at once), and the same without diff3 (the conflict screen).
  // Logged in to the local wiki as its administrator, with what the tests of
  // conflict resolution use: the edit page sent as main.js sends it, and the
  // form that comes back, as a browser would send it on "save"
  async function editPageKit() {
    const syncPackages = require('../../src/sync/packages');
    const syncState = require('../../src/sync/state');
    const outbox = require('../../src/sync/outbox');
    const index = `http://127.0.0.1:${ports.phpPort}/index.php`;
    // A save that fails says why: the exception on the page, and in
    // cache/exception.log (which describeFailure reads)
    const localSettings = getPaths().localSettings;
    if (!fs.readFileSync(localSettings, 'utf8').includes('$wgShowExceptionDetails')) {
      fs.appendFileSync(localSettings, "\n$wgShowExceptionDetails = true;\n$wgDebugLogGroups['exception'] = __DIR__ . '/cache/exception.log';\n");
      // PHP's opcode cache looks at the file again after 2 seconds
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    const jar = new Map();
    const keep = response => {
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const at = pair.indexOf('=');
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
    };
    const cookies = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const apiAs = async (params, method = 'POST') => {
      const body = new URLSearchParams({ format: 'json', formatversion: '2', ...params });
      const response = await fetch(method === 'GET' ? `http://127.0.0.1:${ports.phpPort}/api.php?${body}` : `http://127.0.0.1:${ports.phpPort}/api.php`, {
        method, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookies() }, body: method === 'GET' ? undefined : body
      });
      keep(response);
      return response.json();
    };
    // A form sent to the edit page: { status, html }
    const submit = async (title, fields) => {
      const response = await fetch(`${index}?${new URLSearchParams({ title, action: 'submit' })}`, {
        method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookies() }, body: new URLSearchParams(fields)
      });
      keep(response);
      const html = await response.text();
      // For an assertion's message: the status, and what the page and the log say
      const says = () => `HTTP ${response.status}\n${html.slice(0, 1500)}\n${describeFailure(html)}`;
      return { status: response.status, html, says, location: response.headers.get('location') };
    };
    // A page of the local wiki, as the logged-in browser gets it
    const page = async params => {
      const response = await fetch(`${index}?${new URLSearchParams(params)}`, { headers: { Cookie: cookies() } });
      keep(response);
      return response.text();
    };
    const decode = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
    // What the edit form holds, as a browser would send it on "save"
    const formOf = html => {
      const form = (/<form[^>]*id=["']editform["'][\s\S]*?<\/form>/.exec(html) || [''])[0];
      const fields = {};
      for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
        const attribute = name => {
          const found = new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`).exec(tag);
          return found ? decode(found[1] !== undefined ? found[1] : found[2]) : null;
        };
        const type = attribute('type') || 'text';
        if (attribute('name') && (['hidden', 'text'].includes(type) || (type === 'checkbox' && /\schecked/.test(tag)))) {
          fields[attribute('name')] = attribute('value') || '';
        }
      }
      for (const [, name, text] of form.matchAll(/<textarea[^>]*name=["']([^"']*)["'][^>]*>([\s\S]*?)<\/textarea>/g)) {
        fields[name] = decode(text).replace(/^\n/, '');
      }
      return { found: Boolean(form), fields, conflict: /id=["']wpTextbox2["']/.test(html) };
    };
    const { logintoken } = (await apiAs({ action: 'query', meta: 'tokens', type: 'login' }, 'GET')).query.tokens;
    expect((await apiAs({ action: 'clientlogin', username: CONFIG.adminUser, password: CONFIG.adminPassword, logintoken, loginreturnurl: `${index}` })).clientlogin.status).to.equal('PASS');
    const { csrftoken } = (await apiAs({ action: 'query', meta: 'tokens' }, 'GET')).query.tokens;

    const LINES = ['שורה א', 'שורה ב', 'שורה ג', 'שורה ד', 'שורה ה'];
    const lines = (...changes) => LINES.map((line, i) => changes[i] || line).join('\n');
    const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let nextRev = 95000;
    // The "site's" revision `text` of `title`, imported
    const importRevision = async (title, pageId, timestamp, text, ns = 0) => {
      nextRev += 1;
      const file = path.join(dataDir, `פתרון-${nextRev}.xml`);
      fs.writeFileSync(file, `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo><sitename>המכלול</sitename><dbname>hamichlol_main-mw_</dbname>
    <base>https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99</base>
    <generator>MediaWiki ${getStatus().tools.mediawiki.version}</generator><case>first-letter</case></siteinfo>
  <page><title>${escape(title)}</title><ns>${ns}</ns><id>${pageId}</id>
    <revision><id>${nextRev}</id><timestamp>${timestamp}</timestamp>
      <contributor><username>עורך באתר</username><id>77</id></contributor><comment>מהאתר</comment>
      <model>wikitext</model><format>text/x-wiki</format>
      <text xml:space="preserve">${escape(text)}</text><sha1>${sha1Base36(text)}</sha1></revision></page>
</mediawiki>
`);
      await syncPackages.importExportFile(file);
      return nextRev;
    };
    const topOf = async title => (await apiAs({ action: 'query', prop: 'revisions', titles: title, rvprop: 'ids|content|user', rvslots: 'main' }, 'GET')).query.pages[0].revisions[0];
    const entryOf = title => syncState.readOutbox(dataDir).entries[title];

    // The first post of a resolution, as main.js sends it (a save attempt
    // with the user's token): never saved (the page's current revision stays
    // `current`), and the form that comes back is the app's: its kind of
    // resolution and its one-time code carried on, the field of the first
    // post not, VisualEditor off, the second save button there
    async function firstPost(title, mine, base, current, { token = csrftoken, extra = {} } = {}) {
      const first = await submit(title, { ...wikiSettings.resolveFormFields({ text: mine, summary: 'עריכה מקומית', editRevId: base, againstCurrent: false, token, nonce: NONCE }), ...extra });
      expect(first.status, first.says()).to.equal(200);
      expect((await topOf(title)).revid).to.equal(current);
      const form = formOf(first.html);
      expect(form.found, first.html.slice(0, 500)).to.be.true;
      expect(form.fields).to.include({ hamichlolNonce: NONCE, wpSummary: 'עריכה מקומית' });
      // A merge; or, in a conflict, the form in place of MediaWiki's screen or TwoColConflict's
      expect(form.fields.hamichlolResolve).to.be.oneOf(['1', wikiSettings.RESOLVE_REPLACE, wikiSettings.RESOLVE_COLUMNS]);
      expect(form.fields).not.to.have.property('hamichlolResolveFirst');
      expect(form.fields.wpEditToken).to.match(/[0-9a-f]{32,}\+\\$/);
      expect(form.fields.wpEdittime || '').to.equal('');
      expect(first.html).to.match(/"wgAction":"submit"/);
      expect(first.html).not.to.include(VE_INIT);
      expect(uploadButton(first.html)).to.be.true;
      expect(softwareOnly(first.html), first.html.slice(0, 3000)).to.be.true;
      return first;
    }

    // One page through the loop: `mine` the local edit, `theirs` the site's
    // newer revision. Resolves with the form that came back from "save".
    async function conflictOn(title, pageId, mine, theirs, options = {}) {
      const ns = options.ns || 0;
      await importRevision(title, pageId, '2026-01-01T10:00:00Z', lines(), ns);
      const base = (await topOf(title)).revid;
      const edit = await apiAs({ action: 'edit', title, text: mine, summary: 'עריכה מקומית', token: csrftoken });
      expect(edit.edit, JSON.stringify(edit)).to.include({ result: 'Success' });
      await outbox.scan();
      expect(entryOf(title)).to.include({ status: 'pending', baseLocalRev: base });
      // The site answered editconflict
      const kept = syncState.readOutbox(dataDir);
      Object.assign(kept.entries[title], { status: 'conflict', conflict: 'changedOnSite' });
      syncState.writeOutbox(dataDir, kept);
      // Its newer revision, imported: the page's current one here
      const siteRev = await importRevision(title, pageId, '2030-01-01T10:00:00Z', theirs, ns);
      const imported = await topOf(title);
      expect(imported.slots.main.content).to.equal(theirs);
      await outbox.scan();
      expect(entryOf(title)).to.include({ status: 'conflict', conflict: 'changedOnSite' });

      const first = await firstPost(title, mine, base, imported.revid, options);
      return { first, saved: first, siteRev, imported, base };
    }

    // The same when the site's revision is older than the local edit by the
    // clock: imported under the edit, then copied on top of it
    // (bringSiteRevisionUp, as prepareResolution does), and the edit page
    // opened on the edit's base. Resolves with the form back from "save".
    async function siteCopyOn(title, pageId, mine, theirs) {
      await importRevision(title, pageId, '2026-01-01T10:00:00Z', lines());
      const base = (await topOf(title)).revid;
      const edit = await apiAs({ action: 'edit', title, text: mine, summary: 'עריכה מקומית', token: csrftoken });
      expect(edit.edit, JSON.stringify(edit)).to.include({ result: 'Success' });
      const local = (await topOf(title)).revid;
      await outbox.scan();
      const kept = syncState.readOutbox(dataDir);
      Object.assign(kept.entries[title], { status: 'conflict', conflict: 'changedOnSite' });
      syncState.writeOutbox(dataDir, kept);
      // Older than the edit: importDump.php puts it under it
      const siteRev = await importRevision(title, pageId, '2026-06-01T10:00:00Z', theirs);
      expect((await topOf(title)).revid).to.equal(local);
      await outbox.scan();
      expect(entryOf(title)).to.include({ status: 'conflict', localRev: local });

      const record = syncState.readPages(dataDir)[title];
      expect(record).to.include({ rev: siteRev, timestamp: '2026-06-01T10:00:00Z' });
      const copy = await outbox._internal.bringSiteRevisionUp(entryOf(title), record, () => {});
      const top = await topOf(title);
      expect(top).to.include({ revid: copy.localRev, parentid: local, user: 'Maintenance script' });
      // The site's text exactly
      expect(top.slots.main.content).to.equal(theirs);
      expect(syncState.readOutbox(dataDir).siteCopies[String(entryOf(title).pageId)]).to.deep.equal({ localRev: copy.localRev, siteRev, siteTimestamp: '2026-06-01T10:00:00Z', sha1: record.sha1 });
      await outbox.scan();
      expect(entryOf(title)).to.include({ status: 'conflict', localRev: local, showsSiteCopy: true });
      // Asked again (left without saving): the same copy, not a second one
      expect(await outbox._internal.bringSiteRevisionUp(entryOf(title), record, () => {})).to.deep.equal(copy);
      expect((await topOf(title)).revid).to.equal(copy.localRev);

      const saved = await firstPost(title, mine, base, copy.localRev);
      return { saved, siteRev, copy: copy.localRev, local, base };
    }

    // An edit whose base is not known (the page's record went: which revision
    // of the site the local one it was made on is, is not known), and the
    // site's newer revision imported: the edit page opened on the local
    // revision the edit was made on, as prepareResolution opens it since the
    // owner's decision of 8 December 2026. Resolves with the form back from "save".
    async function unknownBaseOn(title, pageId, mine, theirs) {
      await importRevision(title, pageId, '2026-01-01T10:00:00Z', lines());
      const base = (await topOf(title)).revid;
      const pagesFile = path.join(dataDir, 'sync-pages.json');
      const records = JSON.parse(fs.readFileSync(pagesFile, 'utf8'));
      delete records[title];
      fs.writeFileSync(pagesFile, JSON.stringify(records));
      const edit = await apiAs({ action: 'edit', title, text: mine, summary: 'עריכה מקומית', token: csrftoken });
      expect(edit.edit, JSON.stringify(edit)).to.include({ result: 'Success' });
      await outbox.scan();
      expect(entryOf(title)).to.include({ status: 'conflict', conflict: 'baseUnknown', baseLocalRev: base });
      const siteRev = await importRevision(title, pageId, '2030-01-01T10:00:00Z', theirs);
      const imported = await topOf(title);
      expect(imported.slots.main.content).to.equal(theirs);
      await outbox.scan();
      expect(entryOf(title)).to.include({ status: 'conflict', conflict: 'baseUnknown', baseLocalRev: base });
      const saved = await firstPost(title, mine, entryOf(title).baseLocalRev, imported.revid);
      return { saved, siteRev, imported, base };
    }

    // Saved from the form `answer` came with: with "save", or with "save and
    // upload" (upload), as a browser sends the button pressed
    const saveFrom = (title, answer, fields = {}, { upload = false } = {}) => submit(title, {
      ...formOf(answer.html).fields, ...fields, ...(upload ? { [wikiSettings.RESOLVE_UPLOAD_BUTTON]: wikiSettings.RESOLVE_UPLOAD_LABEL } : { wpSave: '1' })
    });

    // In place of MediaWiki's conflict screen (two boxes, the site's text in
    // the upper one), the answer is the edit form: the user's text `mine` in
    // its one box, the differences from the site's text `theirs` above it,
    // editRevId the current revision `current` (so saving replaces it), and
    // the notice that says so (the owner's decision, 14 December 2026)
    const replaced = (answer, mine, theirs, current) => {
      expect(answer.status, answer.says()).to.equal(200);
      const form = formOf(answer.html);
      expect(form.found, answer.html.slice(0, 500)).to.be.true;
      expect(form.conflict, 'no second box').to.be.false;
      expect(answer.html).to.not.include('mw-explainconflict');
      expect(says(answer.html, 'replace'), answer.html.slice(0, 3000)).to.be.true;
      expect(says(answer.html, 'core')).to.be.false;
      expect(form.fields.wpTextbox1.replace(/\n$/, '')).to.equal(mine);
      expect(form.fields).to.include({ editRevId: String(current), hamichlolResolve: wikiSettings.RESOLVE_REPLACE, hamichlolNonce: NONCE });
      expect(form.fields).to.not.have.property('hamichlolResolveFirst');
      expect(form.fields.wpEdittime || '').to.equal('');
      expect(form.fields.wpEditToken).to.match(/[0-9a-f]{32,}\+\\$/);
      expect(form.fields.wpUnicodeCheck).to.equal(wikiSettings.UNICODE_CHECK);
      // The differences, inside the form, above the box: from the site's
      // text (deleted) to the user's (added)
      const formHtml = (/<form[^>]*id=["']editform["'][\s\S]*?<\/form>/.exec(answer.html) || [''])[0];
      const diff = formHtml.slice(formHtml.indexOf('id="wikiDiff"'), formHtml.indexOf('name="wpTextbox1"'));
      expect(formHtml.indexOf('id="wikiDiff"'), 'the differences in the form').to.be.above(-1);
      expect(diff).to.include('diff-deletedline').and.to.include('diff-addedline');
      const changed = (text, other) => text.split('\n').find((line, i) => line !== other.split('\n')[i]);
      for (const word of [...changed(theirs, mine).split(' '), ...changed(mine, theirs).split(' ')]) {
        expect(diff, word).to.include(word);
      }
      expect(uploadButton(answer.html)).to.be.true;
      expect(softwareOnly(answer.html), answer.html.slice(0, 3000)).to.be.true;
      expect(answer.html).not.to.include(VE_INIT);
      return form;
    };

    return { submit, page, formOf, topOf, entryOf, lines, conflictOn, siteCopyOn, unknownBaseOn, importRevision, apiAs, csrftoken, outbox, saveFrom, replaced };
  }

  // The one-time code of the resolutions here, and what the pages say
  const NONCE = '0123456789abcdef0123456789abcdef';
  const uploadButton = html => /<input[^>]*name=["']hamichlolUpload["']/.test(html);
  const says = (html, name) => html.includes(wikiSettings.RESOLVE_TEXTS[name].replace(/"/g, '&quot;')) || html.includes(wikiSettings.RESOLVE_TEXTS[name]) ||
    html.includes(wikiSettings.RESOLVE_TEXTS[name].replace(/"/g, '&#34;'));
  // The address MediaWiki redirected to after a save: what it carries for
  // the app (the code, the revision saved and the kind of the form) after
  // "save and upload" (carried) or "save" (carriedSaved), or null
  const carried = answer => new URL(answer.location, 'http://127.0.0.1/').searchParams.get(wikiSettings.RESOLVE_UPLOADED_PARAM);
  const carriedSaved = answer => new URL(answer.location, 'http://127.0.0.1/').searchParams.get(wikiSettings.RESOLVE_SAVED_PARAM);
  const carriesCode = answer => carried(answer) !== null;
  // The page modules and styles of a page, as its HTML lists them
  const pageModules = html => JSON.parse((/RLPAGEMODULES=(\[[^\]]*\])/.exec(html) || [null, '[]'])[1]);
  // Only the software's own scripts and styles: no site script (MediaWiki:Common.js),
  // gadget or user script, none to be loaded later (safemode), no site styles
  const softwareOnly = html => !pageModules(html).some(name => name === 'site' || name === 'user' || name.startsWith('ext.gadget.')) &&
    /modules=startup[^"]*safemode=1/.test(html) && !/modules=[^"]*site\.styles/.test(html);

  // The module that offers the switch to VisualEditor on a page
  const VE_INIT = 'ext.visualEditor.desktopArticleTarget.init';

  // The diff3 install.php found for the local wiki (in LocalSettings.php), or null
  function installerDiff3() {
    const found = /^\$wgDiff3\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(fs.readFileSync(getPaths().localSettings, 'utf8'));
    // Written by LocalSettingsGenerator::escapePhpString
    const file = found ? found[1].replace(/\\(.)/g, (all, character) => ({ n: '\n', r: '\r', t: '\t' }[character] || character)) : '';
    return file && fs.existsSync(file) ? file : null;
  }

  it('should resolve a conflict in the local edit page, and take the result for an edit on the site\'s revision', async function() {
    const { submit, page, formOf, topOf, entryOf, lines, conflictOn, outbox, saveFrom, apiAs, csrftoken, replaced } = await editPageKit();

    // A site script that would press "save and upload" as the page loads:
    // never on the app's forms (softwareOnly, in firstPost), as on the login
    // page; on a normal edit page it loads
    const common = await apiAs({ action: 'edit', title: 'MediaWiki:Common.js', text: "$( function () { $( '#hamichlolUpload' ).trigger( 'click' ); } );", token: csrftoken });
    expect(common.edit, JSON.stringify(common)).to.include({ result: 'Success' });
    await apiAs({ action: 'edit', title: 'MediaWiki:Common.css', text: '#hamichlolUploadWidget { opacity: 0; }', token: csrftoken });
    // A normal edit still offers VisualEditor, the site's script and styles,
    // and has no second save button: only the app's form is kept off them
    const normal = await page({ title: 'עמוד ראשי', action: 'edit' });
    expect(normal).to.include(VE_INIT);
    expect(uploadButton(normal)).to.be.false;
    expect(pageModules(normal)).to.include('site');
    expect(softwareOnly(normal)).to.be.false;
    // The local API says the hooks are there (the app asks before its first post)
    const general = (await apiAs({ action: 'query', meta: 'siteinfo', siprop: 'general' }, 'GET')).query.general;
    expect(general[wikiSettings.RESOLVE_HOOKS_FLAG]).to.equal(wikiSettings.RESOLVE_HOOKS_VERSION);
    // Nor by a link: the app's form is a post with its code
    const linked = await page({ title: 'עמוד ראשי', action: 'edit', hamichlolResolve: '1', hamichlolNonce: NONCE });
    expect(linked).to.include(VE_INIT);
    expect(uploadButton(linked)).to.be.false;
    expect(softwareOnly(linked)).to.be.false;
    expect(says(linked, 'merge')).to.be.false;
    // Posted without a well-formed code: an ordinary form
    const noCode = await submit('עמוד ראשי', { wpTextbox1: 'x', wpDiff: '1', hamichlolResolve: '1', hamichlolNonce: 'abc', wpUltimateParam: '1' });
    expect(uploadButton(noCode.html)).to.be.false;
    expect(says(noCode.html, 'merge')).to.be.false;
    // An ordinary save (a page created, then edited) whose request asks
    // MediaWiki to extend the address after it, the app's parameter
    // percent-encoded (as a page's script could send): nothing is added, on
    // any save (the review of 7e7bcb2)
    const extended = `x=1&hamichlolUploade%64=${NONCE}.999`;
    for (const step of ['created', 'edited']) {
      const form = formOf(await page({ title: 'הפניה מורחבת', action: 'edit' }));
      expect(form.fields.wpEditToken, step).to.be.a('string');
      const plain = await submit('הפניה מורחבת', { ...form.fields, wpTextbox1: `טקסט ${step}`, wpSave: '1', wpExtraQueryRedirect: extended });
      expect(plain.status, plain.says()).to.equal(302);
      expect(carriesCode(plain), plain.location).to.be.false;
      expect(carriedSaved(plain), plain.location).to.equal(null);
      expect(plain.location, step).to.not.include('x=1').and.to.not.include('hamichlolUploade');
    }

    // Overlapping: in place of MediaWiki's conflict screen, as the answer to
    // the first post, the edit form with the user's text, the differences
    // from the site's text above it, on the current revision (no TwoColConflict
    // in this wiki yet)
    const mineOverlap = lines(null, null, null, null, 'שורה ה מקומית');
    const theirsOverlap = lines(null, null, null, null, 'שורה ה באתר');
    const overlap = await conflictOn('פתרון חופף', 96001, mineOverlap, theirsOverlap);
    replaced(overlap.first, mineOverlap, theirsOverlap, overlap.imported.revid);
    // The extension's and the core's own scripts still load there
    expect(pageModules(overlap.first.html)).to.include('ext.wikiEditor');
    // "Save and upload" on a save that does not go through (the form posted
    // again on the old base: a conflict again): no redirect, no code, the
    // same form again
    const again = await saveFrom('פתרון חופף', overlap.first, { editRevId: String(overlap.base), wpTextbox1: mineOverlap }, { upload: true });
    replaced(again, mineOverlap, theirsOverlap, overlap.imported.revid);
    expect((await topOf('פתרון חופף')).revid).to.equal(overlap.imported.revid);
    // Saved from it with "save and upload": saved at once, no second
    // conflict, the text what the box held; the address after the save
    // carries the code, the revision and the kind of the form
    const resolvedText = lines(null, null, null, null, 'שורה ה באתר ומקומית');
    // (and a field that asks MediaWiki to add the app's parameter to the
    // address after the save, as a script could add: dropped)
    const resolved = await saveFrom('פתרון חופף', overlap.first, { wpTextbox1: resolvedText, wpExtraQueryRedirect: `${wikiSettings.RESOLVE_UPLOADED_PARAM}=${NONCE}.1` }, { upload: true });
    expect(resolved.status, resolved.says()).to.equal(302);
    const top = await topOf('פתרון חופף');
    // The code, the revision that save made, and the kind of the form
    expect(carried(resolved), resolved.location).to.equal(`${NONCE}.${top.revid}-replace`);
    expect(new URL(resolved.location, 'http://127.0.0.1/').searchParams.getAll(wikiSettings.RESOLVE_UPLOADED_PARAM)).to.have.lengthOf(1);
    expect(carriedSaved(resolved), resolved.location).to.equal(null);
    expect(top.parentid).to.equal(overlap.imported.revid);
    expect(top.slots.main.content).to.equal(resolvedText);
    await outbox.scan();
    expect(entryOf('פתרון חופף')).to.deep.include({
      localRev: top.revid, base: { rev: overlap.siteRev, timestamp: '2030-01-01T10:00:00Z' }, baseLocalRev: overlap.imported.revid, status: 'pending', conflict: null
    });

    // A session that failed (a token that is not the user's): nothing saved
    // (firstPost checks), the form back with the user's token and the notice
    // of a merge, both buttons there
    const badToken = await conflictOn('פתרון אסימון שגוי', 96005, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'), { token: 'ffffffffffffffffffffffffffffffff+\\' });
    expect(formOf(badToken.first.html).conflict).to.be.false;
    expect(says(badToken.first.html, 'merge'), badToken.first.html.slice(0, 3000)).to.be.true;

    // A line apart: where install.php found a GNU diff3 (on the Windows runner
    // too, 8 December 2026) the merge succeeds, and is held back with a
    // message: nothing saved, the form with the user's text on its base; the
    // next save merges and saves. Where it found none, the conflict screen
    const settings = getPaths().localSettings;
    const apart = await conflictOn('פתרון ממוזג', 96002, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'));
    console.log(`diff3 found by install.php: ${installerDiff3()}`);
    if (!installerDiff3()) {
      // No GNU diff3 on this computer: install.php left the merge off
      replaced(apart.first, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'), apart.imported.revid);
      return;
    }
    const held = formOf(apart.first.html);
    expect(held.conflict).to.be.false;
    expect(apart.first.html).to.include('עדיין לא נשמר דבר').and.to.include('cdx-message--error');
    // Its message alone, not the notice besides
    expect(says(apart.first.html, 'merge')).to.be.false;
    expect(held.fields.wpTextbox1.replace(/\n$/, '')).to.equal(lines('שורה א מקומית'));
    expect(held.fields.editRevId).to.equal(String(apart.base));
    // Saved with "save": merged; no code to upload after it, even when the
    // request asks MediaWiki to add it (wpExtraQueryRedirect, as a script on
    // the form could); the code, the revision and the kind (a merge) in the
    // parameter of "save" (the review of d4bfadd)
    const merged = await saveFrom('פתרון ממוזג', apart.first, { wpExtraQueryRedirect: `${wikiSettings.RESOLVE_UPLOADED_PARAM}=${NONCE}.1` });
    expect(merged.status, merged.says()).to.equal(302);
    expect(carriesCode(merged)).to.be.false;
    expect(merged.location).to.not.include(wikiSettings.RESOLVE_UPLOADED_PARAM);
    expect(carriedSaved(merged), merged.location).to.equal(`${NONCE}.${(await topOf('פתרון ממוזג')).revid}-merge`);
    expect((await topOf('פתרון ממוזג')).slots.main.content).to.equal(lines('שורה א מקומית', null, null, null, 'שורה ה באתר'));
    await outbox.scan();
    expect(entryOf('פתרון ממוזג')).to.deep.include({ base: { rev: apart.siteRev, timestamp: '2030-01-01T10:00:00Z' }, status: 'pending' });

    // The same without diff3: the conflict screen at once
    const before = fs.readFileSync(settings, 'utf8');
    fs.writeFileSync(settings, `${before}\n$wgDiff3 = '${path.join(dataDir, 'no-diff3')}';\n`);
    // PHP's opcode cache looks at the file again after 2 seconds
    await new Promise(resolve => setTimeout(resolve, 3000));
    try {
      const without = await conflictOn('פתרון בלי diff3', 96003, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'));
      replaced(without.first, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'), without.imported.revid);
      // Saved with "save": the box over the site's text, no second conflict,
      // and pending on the site's revision
      const saved = await saveFrom('פתרון בלי diff3', without.first);
      expect(saved.status, saved.says()).to.equal(302);
      expect(carriesCode(saved)).to.be.false;
      const savedTop = await topOf('פתרון בלי diff3');
      // The kind of the form, for a later upload from the screen
      expect(carriedSaved(saved), saved.location).to.equal(`${NONCE}.${savedTop.revid}-replace`);
      expect(savedTop).to.include({ parentid: without.imported.revid });
      expect(savedTop.slots.main.content).to.equal(lines('שורה א מקומית'));
      await outbox.scan();
      expect(entryOf('פתרון בלי diff3')).to.deep.include({
        localRev: savedTop.revid, base: { rev: without.siteRev, timestamp: '2030-01-01T10:00:00Z' }, baseLocalRev: without.imported.revid, status: 'pending', conflict: null
      });
    } finally {
      fs.writeFileSync(settings, before);
    }
  });

  it('should leave the conflict screen to MediaWiki where another extension took it over, and say so', async function() {
    const { formOf, topOf, lines, conflictOn, saveFrom } = await editPageKit();
    // Another extension that resolves conflicts (as TwoColConflict does, in
    // AlternateEdit, before the hooks of the edit form): for the requests of
    // this test alone
    const settings = getPaths().localSettings;
    const before = fs.readFileSync(settings, 'utf8');
    fs.writeFileSync(settings, `${before}
$wgHooks['AlternateEdit'][] = static function ( $editPage ) {
\tif ( $editPage->getContext()->getRequest()->getCheck( 'hamichlolTestOtherHelper' ) ) {
\t\t$editPage->setEditConflictHelperFactory( static fn ( $label ) => new \\MediaWiki\\EditPage\\TextConflictHelper(
\t\t\t$editPage->getTitle(), $editPage->getContext()->getOutput(), \\MediaWiki\\MediaWikiServices::getInstance()->getStatsFactory(),
\t\t\t$label, \\MediaWiki\\MediaWikiServices::getInstance()->getContentHandlerFactory() ) );
\t}
};
`);
    // PHP's opcode cache looks at the file again after 2 seconds
    await new Promise(resolve => setTimeout(resolve, 3000));
    try {
      const mine = lines(null, null, null, null, 'שורה ה מקומית');
      const theirs = lines(null, null, null, null, 'שורה ה באתר');
      const other = await conflictOn('פתרון במסך של הרחבה אחרת', 96031, mine, theirs, { extra: { hamichlolTestOtherHelper: '1' } });
      // No fatal error: MediaWiki's own screen (two boxes), its notice, the
      // kind of a merge (nothing in the question before the upload)
      expect(other.first.status, other.first.says()).to.equal(200);
      const form = formOf(other.first.html);
      expect(form.conflict, other.first.html.slice(0, 3000)).to.be.true;
      expect(says(other.first.html, 'core'), other.first.html.slice(0, 3000)).to.be.true;
      expect(says(other.first.html, 'replace')).to.be.false;
      expect(form.fields).to.include({ hamichlolResolve: '1', hamichlolNonce: NONCE, editRevId: String(other.imported.revid) });
      const resolvedText = lines(null, null, null, null, 'שורה ה באתר ומקומית');
      const saved = await saveFrom('פתרון במסך של הרחבה אחרת', other.first, { wpTextbox1: resolvedText });
      expect(saved.status, saved.says()).to.equal(302);
      const top = await topOf('פתרון במסך של הרחבה אחרת');
      expect(top.slots.main.content).to.equal(resolvedText);
      expect(carriedSaved(saved), saved.location).to.equal(`${NONCE}.${top.revid}-merge`);
    } finally {
      fs.writeFileSync(settings, before);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  });

  it('should show the changes when saving overwrites the site\'s text, and say so', async function() {
    const { submit, formOf, topOf, lines, importRevision, csrftoken } = await editPageKit();
    const title = 'פתרון בדריסה';
    await importRevision(title, 96006, '2026-01-01T10:00:00Z', lines());
    const current = (await topOf(title)).revid;
    const mine = lines('שורה א מקומית');
    const shown = await submit(title, wikiSettings.resolveFormFields({ text: mine, summary: '', editRevId: current, againstCurrent: true, token: csrftoken, nonce: NONCE }));
    expect(shown.status, shown.says()).to.equal(200);
    expect((await topOf(title)).revid).to.equal(current);
    expect(says(shown.html, 'overwrite'), shown.html.slice(0, 3000)).to.be.true;
    expect(uploadButton(shown.html)).to.be.true;
    expect(softwareOnly(shown.html), shown.html.slice(0, 3000)).to.be.true;
    const form = formOf(shown.html);
    expect(form.fields).to.include({ hamichlolResolve: 'overwrite', hamichlolNonce: NONCE });
  });

  it('should resolve a conflict with a revision of the site older than the local edit, on a copy of it put on top', async function() {
    const { formOf, topOf, entryOf, lines, siteCopyOn, outbox, saveFrom, replaced } = await editPageKit();

    // Overlapping: the user's text against the site's (on the copy) at once,
    // then the resolution saved from it
    const overlap = await siteCopyOn('-ישנה מהאתר, חופף', 96011, lines(null, null, null, null, 'שורה ה מקומית'), lines(null, null, null, null, 'שורה ה באתר'));
    replaced(overlap.saved, lines(null, null, null, null, 'שורה ה מקומית'), lines(null, null, null, null, 'שורה ה באתר'), overlap.copy);
    const resolvedText = lines(null, null, null, null, 'שורה ה באתר ומקומית');
    const resolved = await saveFrom('-ישנה מהאתר, חופף', overlap.saved, { wpTextbox1: resolvedText });
    expect(resolved.status, resolved.says()).to.equal(302);
    const top = await topOf('-ישנה מהאתר, חופף');
    expect(top.parentid).to.equal(overlap.copy);
    expect(top.slots.main.content).to.equal(resolvedText);
    await outbox.scan();
    expect(entryOf('-ישנה מהאתר, חופף')).to.deep.include({
      localRev: top.revid, base: { rev: overlap.siteRev, timestamp: '2026-06-01T10:00:00Z' }, baseLocalRev: overlap.copy,
      status: 'pending', conflict: null, includesDiscarded: false, afterMerge: false, showsSiteCopy: false
    });

    // A line apart: held back, then merged, where install.php found a diff3
    const apart = await siteCopyOn('ישנה מהאתר, מרוחק', 96012, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'));
    if (!installerDiff3()) {
      replaced(apart.saved, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'), apart.copy);
      return;
    }
    expect(apart.saved.html).to.include('עדיין לא נשמר דבר');
    const merged = await saveFrom('ישנה מהאתר, מרוחק', apart.saved);
    expect(merged.status, merged.says()).to.equal(302);
    const mergedTop = await topOf('ישנה מהאתר, מרוחק');
    expect(mergedTop.parentid).to.equal(apart.copy);
    expect(mergedTop.slots.main.content).to.equal(lines('שורה א מקומית', null, null, null, 'שורה ה באתר'));
    await outbox.scan();
    expect(entryOf('ישנה מהאתר, מרוחק')).to.deep.include({
      localRev: mergedTop.revid, base: { rev: apart.siteRev, timestamp: '2026-06-01T10:00:00Z' }, baseLocalRev: apart.copy, status: 'pending', conflict: null
    });
  });

  it('should merge an edit whose base was not known from the local revision it was made on', async function() {
    const { formOf, topOf, entryOf, lines, unknownBaseOn, outbox, saveFrom, replaced } = await editPageKit();

    // A line apart: merged into the site's revision where install.php found
    // a diff3 (held back first), not saved over it
    const apart = await unknownBaseOn('בסיס לא ידוע, מרוחק', 96021, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'));
    if (installerDiff3()) {
      expect(apart.saved.html).to.include('עדיין לא נשמר דבר');
      expect(formOf(apart.saved.html).fields).to.include({ editRevId: String(apart.base) });
      const second = await saveFrom('בסיס לא ידוע, מרוחק', apart.saved);
      expect(second.status, second.says()).to.equal(302);
      const merged = await topOf('בסיס לא ידוע, מרוחק');
      expect(merged.parentid).to.equal(apart.imported.revid);
      expect(merged.slots.main.content).to.equal(lines('שורה א מקומית', null, null, null, 'שורה ה באתר'));
      await outbox.scan();
      expect(entryOf('בסיס לא ידוע, מרוחק')).to.deep.include({
        localRev: merged.revid, base: { rev: apart.siteRev, timestamp: '2030-01-01T10:00:00Z' }, baseUnknown: false, baseLocalRev: apart.imported.revid, status: 'pending', conflict: null
      });
    } else {
      replaced(apart.saved, lines('שורה א מקומית'), lines(null, null, null, null, 'שורה ה באתר'), apart.imported.revid);
    }

    // Overlapping: the user's text against the site's, not a save over it
    // before the user saw it
    const overlap = await unknownBaseOn('בסיס לא ידוע, חופף', 96022, lines(null, null, null, null, 'שורה ה מקומית'), lines(null, null, null, null, 'שורה ה באתר'));
    replaced(overlap.saved, lines(null, null, null, null, 'שורה ה מקומית'), lines(null, null, null, null, 'שורה ה באתר'), overlap.imported.revid);
    expect((await topOf('בסיס לא ידוע, חופף')).revid).to.equal(overlap.imported.revid);
    const resolved = await saveFrom('בסיס לא ידוע, חופף', overlap.saved, { wpTextbox1: lines(null, null, null, null, 'שורה ה משניהם') });
    expect(resolved.status, resolved.says()).to.equal(302);
    await outbox.scan();
    expect(entryOf('בסיס לא ידוע, חופף')).to.deep.include({ base: { rev: overlap.siteRev, timestamp: '2030-01-01T10:00:00Z' }, status: 'pending', conflict: null });
  });

  // settleHere and what it reads, against the real wiki, in a namespace other
  // than the main one: the SHA-1 of a revision's text as the API gives it is
  // the export's, and the title prop=revisions&revids= gives is the entry's
  it('should see from the texts here, in a page outside the main namespace, what needs no form', async function() {
    const { topOf, entryOf, lines, importRevision, apiAs, csrftoken, outbox } = await editPageKit();
    const { settleHere, baseTextSha1, localTextSha1 } = outbox._internal;
    const hex = text => require('crypto').createHash('sha1').update(text, 'utf8').digest('hex');
    const pagesFile = path.join(dataDir, 'sync-pages.json');
    const forget = title => {
      const records = JSON.parse(fs.readFileSync(pagesFile, 'utf8'));
      delete records[title];
      fs.writeFileSync(pagesFile, JSON.stringify(records));
    };
    const syncState = require('../../src/sync/state');
    const recordOf = title => syncState.readPages(dataDir)[title];

    // Made on the site's text: the base B, an edit L, and the site's revision M
    // with B's text, older than L (imported under it)
    const title = 'תבנית:בסיס לא ידוע, אותו טקסט';
    await importRevision(title, 96031, '2026-01-01T10:00:00Z', lines(), 10);
    const base = (await topOf(title)).revid;
    forget(title);
    const mine = lines('שורה א מקומית');
    expect((await apiAs({ action: 'edit', title, text: mine, summary: 'עריכה מקומית', token: csrftoken })).edit).to.include({ result: 'Success' });
    await outbox.scan();
    const entry = entryOf(title);
    expect(entry).to.include({ conflict: 'baseUnknown', baseLocalRev: base });
    expect(await baseTextSha1(base, title)).to.equal(hex(lines()));
    expect(await localTextSha1(entry.localRev)).to.equal(hex(mine));
    const siteRev = await importRevision(title, 96031, '2026-06-01T10:00:00Z', lines(), 10);
    expect((await topOf(title)).revid).to.equal(entry.localRev);
    const record = recordOf(title);
    expect(record).to.include({ rev: siteRev });
    // The export's SHA-1 (base 36) is the one of the text here
    expect(BigInt(`0x${hex(lines())}`).toString(36).padStart(31, '0')).to.equal(record.sha1);
    expect(await settleHere(entry, record)).to.include({ settled: 'pending' });
    await outbox.scan();
    expect(entryOf(title)).to.deep.include({ base: { rev: siteRev, timestamp: '2026-06-01T10:00:00Z' }, baseLocalRev: base, status: 'pending', conflict: null });

    // The edit's text is the site's: nothing to upload
    const same = 'תבנית:בסיס לא ידוע, טקסט האתר';
    await importRevision(same, 96032, '2026-01-01T10:00:00Z', lines(), 10);
    forget(same);
    const theirs = lines(null, null, null, null, 'שורה ה באתר');
    expect((await apiAs({ action: 'edit', title: same, text: theirs, summary: 'עריכה מקומית', token: csrftoken })).edit).to.include({ result: 'Success' });
    await outbox.scan();
    const sameEntry = entryOf(same);
    expect(sameEntry).to.include({ conflict: 'baseUnknown' });
    await importRevision(same, 96032, '2030-01-01T10:00:00Z', theirs, 10);
    expect(await settleHere(sameEntry, recordOf(same))).to.include({ settled: 'uploaded' });
    await outbox.scan();
    expect(entryOf(same)).to.be.undefined;
  });

  // TwoColConflict, which the app downloads next to MediaWiki (a clone of
  // its branch here, as the CI workflow makes one): the conflict screen of the
  // resolution is the extension's, and saving the choice made there works
  it('should show TwoColConflict\'s conflict screen once the extension is there, and take the resolution saved from it', async function() {
    const source = process.env.HAMICHLOL_TEST_TWOCOLCONFLICT_DIR;
    if (!source || !fs.existsSync(path.join(source, 'extension.json'))) {
      skipUnlessRequired(this, 'HAMICHLOL_TEST_TWOCOLCONFLICT_DIR does not point at a clone of TwoColConflict');
    }
    const { mediaWikiPath } = getPaths();
    const target = path.join(mediaWikiPath, 'extensions', 'TwoColConflict');
    fs.cpSync(source, target, { recursive: true, filter: file => path.basename(file) !== '.git' });
    // A start with the new settings runs update.php, as for a wiki that got it
    await stopServers();
    ports = await startServers();
    const settings = fs.readFileSync(path.join(mediaWikiPath, 'HamichlolSettings.php'), 'utf8');
    expect(settings).to.include("wfLoadExtension( 'TwoColConflict' );").and.to.include('$wgTwoColConflictBetaFeature = false;');
    expect(getStatus().syncBlocked).to.be.null;

    const { submit, formOf, topOf, entryOf, lines, conflictOn, siteCopyOn, outbox, saveFrom, replaced } = await editPageKit();
    const mine = lines(null, null, null, null, 'שורה ה מקומית');
    const theirs = lines(null, null, null, null, 'שורה ה באתר');
    const { saved, siteRev, imported } = await conflictOn('פתרון בשני טורים', 96004, mine, theirs);
    // The extension's screen, in place of MediaWiki's two boxes, at once;
    // the notice says the rows are preselected to the user's text, as the
    // extension does (HtmlSideSelectorComponent)
    expect(saved.html).to.include('mw-twocolconflict-split-view');
    expect(says(saved.html, 'twoColumns'), saved.html.slice(0, 3000)).to.be.true;
    expect(saved.html).to.match(/name=["']mw-twocolconflict-side-selector\[\d+\]["'][^>]*value=["']your["'][^>]*checked|checked[^>]*name=["']mw-twocolconflict-side-selector\[\d+\]["'][^>]*value=["']your["']/);
    const screen = formOf(saved.html);
    expect(screen.conflict).to.be.false;
    expect(screen.fields.editRevId).to.equal(String(imported.revid));
    // As it was, the kind of its form aside
    expect(says(saved.html, 'replace')).to.be.false;
    expect(screen.fields.hamichlolResolve).to.equal(wikiSettings.RESOLVE_COLUMNS);
    const rows = Object.keys(screen.fields).filter(name => /^mw-twocolconflict-split-content\[\d+\]\[(your|other|copy)\]$/.test(name));
    expect(rows.some(name => name.endsWith('[your]'))).to.be.true;
    expect(rows.some(name => name.endsWith('[other]'))).to.be.true;
    // The user's side of every conflicting row, as the radio buttons send it
    const choice = {};
    for (const [, row] of saved.html.matchAll(/name=["']mw-twocolconflict-side-selector\[(\d+)\]["']/g)) {
      choice[`mw-twocolconflict-side-selector[${row}]`] = 'your';
    }
    expect(Object.keys(choice)).not.to.be.empty;
    // Saved with "save and upload": the code after the save
    // The extension's own scripts load on its screen; the site's do not
    expect(pageModules(saved.html).some(name => name.startsWith('ext.TwoColConflict'))).to.be.true;
    const resolved = await submit('פתרון בשני טורים', { ...screen.fields, ...choice, [wikiSettings.RESOLVE_UPLOAD_BUTTON]: wikiSettings.RESOLVE_UPLOAD_LABEL });
    expect(resolved.status, resolved.says()).to.equal(302);
    const top = await topOf('פתרון בשני טורים');
    expect(carried(resolved), resolved.location).to.equal(`${NONCE}.${top.revid}-columns`);
    expect(top.parentid).to.equal(imported.revid);
    expect(top.slots.main.content).to.equal(mine);
    await outbox.scan();
    expect(entryOf('פתרון בשני טורים')).to.deep.include({
      localRev: top.revid, base: { rev: siteRev, timestamp: '2030-01-01T10:00:00Z' }, baseLocalRev: imported.revid, status: 'pending', conflict: null
    });

    // The same on a copy of a revision of the site older than the edit
    const old = await siteCopyOn('ישנה מהאתר, בשני טורים', 96013, mine, theirs);
    expect(old.saved.html).to.include('mw-twocolconflict-split-view');
    expect(formOf(old.saved.html).fields.editRevId).to.equal(String(old.copy));
    // With "save" alone, the site's text chosen in every row (a null edit:
    // no revision): no code to upload; the kind of TwoColConflict's screen
    // in the parameter of "save"
    const plain = await submit('ישנה מהאתר, בשני טורים', { ...formOf(old.saved.html).fields, ...Object.fromEntries([...old.saved.html.matchAll(/name=["']mw-twocolconflict-side-selector\[(\d+)\]["']/g)].map(([, row]) => [`mw-twocolconflict-side-selector[${row}]`, 'other'])), wpSave: '1' });
    expect(plain.status, plain.says()).to.equal(302);
    expect(carriesCode(plain)).to.be.false;
    const plainTop = await topOf('ישנה מהאתר, בשני טורים');
    expect(plainTop.revid).to.equal(old.copy);
    expect(carriedSaved(plain), plain.location).to.equal(`${NONCE}-columns`);
    expect(plainTop.slots.main.content).to.equal(theirs);

    // A talk page: no "suggested resolution" ($wgTwoColConflictSuggestResolution
    // off), so the extension leaves it to MediaWiki's screen, and in its place
    // comes the user's text against the site's
    expect(settings).to.include('$wgTwoColConflictSuggestResolution = false;');
    const talk = await conflictOn('שיחה:פתרון בדף שיחה', 96014, mine, theirs, { ns: 1 });
    expect(talk.first.html).to.not.include('mw-twocolconflict-split-view');
    replaced(talk.first, mine, theirs, talk.imported.revid);
    // Saved with "save and upload": the box over the site's text, the kind
    // in the address after the save, pending on the site's revision
    const talkSaved = await saveFrom('שיחה:פתרון בדף שיחה', talk.first, {}, { upload: true });
    expect(talkSaved.status, talkSaved.says()).to.equal(302);
    const talkTop = await topOf('שיחה:פתרון בדף שיחה');
    expect(carried(talkSaved), talkSaved.location).to.equal(`${NONCE}.${talkTop.revid}-replace`);
    expect(talkTop.parentid).to.equal(talk.imported.revid);
    expect(talkTop.slots.main.content).to.equal(mine);
    await outbox.scan();
    expect(entryOf('שיחה:פתרון בדף שיחה')).to.deep.include({
      localRev: talkTop.revid, base: { rev: talk.siteRev, timestamp: '2030-01-01T10:00:00Z' }, baseLocalRev: talk.imported.revid, status: 'pending', conflict: null
    });
  });

  it('should listen on the loopback interface only', async function() {
    if (process.platform !== 'linux') {
      this.skip();
    }
    const state = readJson(getPaths().runStateFile);
    const command = pid => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');

    expect(command(state.mysql.pid)).to.include('--bind-address=127.0.0.1');
    expect(command(state.mysql.pid)).to.include(`--datadir=${getPaths().dbDataDir}`);
    expect(command(state.php.pid)).to.include(`127.0.0.1:${ports.phpPort}`);
  });

  it('should shut the database down cleanly', async function() {
    const state = readJson(getPaths().runStateFile);

    await stopServers();

    expect(isAlive(state.mysql.pid)).to.be.false;
    expect(isAlive(state.php.pid)).to.be.false;
    expect(getStatus().running).to.be.false;
    expect(fs.existsSync(getPaths().runStateFile)).to.be.false;
  });

  it('should keep the wiki content across a restart of the servers', async function() {
    ports = await startServers();

    const { query } = await api('action=query&meta=siteinfo&siprop=statistics');
    expect(query.statistics.pages).to.be.at.least(1);
    const page = await fetch(`http://127.0.0.1:${ports.phpPort}/index.php?title=Special:Version`);
    expect(page.status, describeFailure(await page.text())).to.equal(200);

    await stopServers();
  });

  it('should recover when the app was killed while the servers were running', async function() {
    // A separate process plays the app, starts the servers and dies
    const script = `
      const manager = require(${JSON.stringify(require.resolve('../../src/server-manager'))});
      manager.setDataPath(${JSON.stringify(dataDir)});
      manager.startServers().then(() => process.kill(process.pid, 'SIGKILL'));
    `;
    const crashed = spawn(process.execPath, ['-e', script], { stdio: 'ignore', env: { ...process.env, DEV_MODE: 'false' } });
    await new Promise(resolve => crashed.once('exit', resolve));

    const leftover = readJson(getPaths().runStateFile);
    // On Windows the database server does not outlive the process that
    // started it; elsewhere it is left running, and the next start stops it
    expect(isAlive(leftover.mysql.pid), 'database left running by the crash').to.equal(process.platform !== 'win32');

    ports = await startServers();

    expect(await waitFor(() => !isAlive(leftover.mysql.pid))).to.be.true;
    const { query } = await api('action=query&meta=siteinfo&siprop=general');
    expect(query.general.sitename).to.equal(CONFIG.wikiName);

    await stopServers();
  });

  // The update.php that runs when the app's settings change fails half-way:
  // the wiki starts on the database copied before it, with sync blocked
  it('should start the wiki as it was when the update of changed settings fails', async function() {
    const { mediaWikiPath, localSettings } = getPaths();
    const wikiSettings = require('../../src/wiki-settings');
    // An update that changes the database (a table, made by MediaWiki's own
    // updater), then fails on SQL an extension got wrong; only when asked to,
    // so the retry below succeeds
    const marker = path.join(dataDir, 'marker.sql');
    const broken = path.join(dataDir, 'broken.sql');
    fs.writeFileSync(marker, 'CREATE TABLE /*_*/hamichlol_test_marker ( id INT );\n');
    fs.writeFileSync(broken, 'CREATE TABLE /*_*/hamichlol_test_broken ( this is not sql );\n');
    const ownSettings = [
      '',
      "$wgHooks['LoadExtensionSchemaUpdates'][] = static function ( $updater ) {",
      `\t$updater->addExtensionTable( 'hamichlol_test_marker', ${JSON.stringify(marker)} );`,
      "\tif ( getenv( 'HAMICHLOL_TEST_FAIL_UPDATE' ) ) {",
      `\t\t$updater->addExtensionTable( 'hamichlol_test_broken', ${JSON.stringify(broken)} );`,
      '\t}',
      '};',
      ''
    ].join('\n');
    fs.appendFileSync(localSettings, ownSettings);
    // As if a newer app had changed the settings since the last update
    fs.writeFileSync(path.join(mediaWikiPath, wikiSettings.SCHEMA_STAMP_FILE), JSON.stringify({ settings: 'older' }));
    const hasMarker = async () => {
      const connection = await require('mysql2/promise').createConnection({ host: '127.0.0.1', port: ports.mysqlPort, user: 'root' });
      try {
        const [rows] = await connection.query(`SHOW TABLES FROM \`${CONFIG.dbName}\` LIKE 'mw_hamichlol_test_marker'`);
        return rows.length > 0;
      } finally {
        await connection.end();
      }
    };

    const restore = setEnv({ HAMICHLOL_TEST_FAIL_UPDATE: '1' });
    try {
      ports = await startServers();
    } finally {
      restore();
    }

    try {
      const { syncBlocked } = getStatus();
      expect(syncBlocked).to.include({ reason: 'settings-update-failed' });
      expect(syncBlocked.details, syncBlocked.details).to.include('hamichlol_test_broken');
      expect(await hasMarker(), 'the table the failed update made').to.be.false;
      expect(JSON.parse(fs.readFileSync(path.join(mediaWikiPath, wikiSettings.SCHEMA_STAMP_FILE), 'utf8')).settings).to.equal('older');
      const { query } = await api('action=query&meta=siteinfo&siprop=statistics|general');
      expect(query.general.sitename).to.equal(CONFIG.wikiName);
      expect(query.statistics.pages).to.be.at.least(1);
      expect(fs.readdirSync(dataDir).filter(name => /settings/.test(name))).to.deep.equal([]);
    } finally {
      await stopServers();
    }

    // Tried again when asked, and it succeeds
    serverManager.retrySettingsUpdate();
    ports = await startServers();
    try {
      expect(getStatus().syncBlocked).to.be.null;
      expect(await hasMarker()).to.be.true;
    } finally {
      await stopServers();
      fs.writeFileSync(localSettings, fs.readFileSync(localSettings, 'utf8').replace(ownSettings, ''));
    }
  });

  it('should refuse to install a second time', async function() {
    const error = await installMediaWiki(CONFIG).then(() => null, failure => failure);

    expect(error).to.be.an('error');
    expect(getStatus()).to.include({ installed: true, running: false });
  });
});
