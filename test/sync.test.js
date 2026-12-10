// Importing pages exported from the site (src/sync): reading the export,
// recording the site's revisions, and running the maintenance scripts, end to
// end with the fake PHP and database server. The fake scripts log each run to
// maintenance.log in the MediaWiki folder (see test/fixtures/fake-php.js).

const { describe, it, before, after, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const {
  FAKE_PHP,
  FAKE_DB_SERVER,
  CAN_RUN_FAKE_PROGRAMS,
  VALID_CONFIG,
  makeTempDir,
  removeDir,
  installFakeProgram,
  isAlive,
  waitFor,
  readLines,
  setEnv
} = require('./helpers');
const { DOWNLOADS } = require('../src/versions');
const serverManager = require('../src/server-manager');
const { readExport, ExportParser, decodeEntities } = require('../src/sync/export-reader');
const syncState = require('../src/sync/state');
const { importExportFile, checkSource, generatorVersion, transcludedTitles } = require('../src/sync/packages');
const background = require('../src/sync/background');

const SITE_BASE = 'https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99';

function revisionXml({ id, timestamp, sha1 = 'abc', text = 'טקסט' }) {
  return `    <revision>
      <id>${id}</id>
      <parentid>${id - 1}</parentid>
      <timestamp>${timestamp}</timestamp>
      <contributor><username>עורך</username><id>5</id></contributor>
      <comment>&lt;b&gt; תקציר</comment>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text bytes="10" sha1="${sha1}" xml:space="preserve">${text}</text>
      <sha1>${sha1}</sha1>
    </revision>
`;
}

// An export shaped like Special:Export's
function exportXml({ base = SITE_BASE, generator = 'MediaWiki 1.46.4', pages = [] } = {}) {
  return `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <dbname>hamichlol_main-mw_</dbname>
    <base>${base}</base>
    <generator>${generator}</generator>
    <case>first-letter</case>
    <namespaces>
      <namespace key="0" case="first-letter" />
      <namespace key="10" case="first-letter">תבנית</namespace>
    </namespaces>
  </siteinfo>
${pages.map(page => `  <page>
    <title>${page.title}</title>
    <ns>${page.ns || 0}</ns>
    <id>${page.id}</id>
${page.redirect ? `    <redirect title="${page.redirect}" />\n` : ''}${page.revisions.map(revisionXml).join('')}  </page>
`).join('')}</mediawiki>
`;
}

const SAMPLE_PAGES = [
  { title: 'ירושלים', id: 7, revisions: [{ id: 100, timestamp: '2026-11-01T10:00:00Z', text: 'שורה &lt;ref&gt; &amp; עוד' }] },
  { title: 'תבנית:מידע &amp; עוד', ns: 10, id: 8, revisions: [{ id: 200, timestamp: '2026-11-02T10:00:00Z' }] },
  {
    title: 'היסטוריה',
    id: 9,
    // Exported with its history, newest first
    revisions: [{ id: 302, timestamp: '2026-11-05T10:00:00Z', sha1: 'new' }, { id: 301, timestamp: '2026-11-03T10:00:00Z', sha1: 'old' }]
  },
  { title: 'הפניה', id: 10, redirect: 'ירושלים', revisions: [{ id: 400, timestamp: '2026-11-04T10:00:00Z' }] }
];

const EXPECTED_PAGES = [
  { title: 'ירושלים', ns: 0, pageId: 7, revId: 100, timestamp: '2026-11-01T10:00:00Z', sha1: 'abc' },
  { title: 'תבנית:מידע & עוד', ns: 10, pageId: 8, revId: 200, timestamp: '2026-11-02T10:00:00Z', sha1: 'abc' },
  { title: 'היסטוריה', ns: 0, pageId: 9, revId: 302, timestamp: '2026-11-05T10:00:00Z', sha1: 'new' },
  { title: 'הפניה', ns: 0, pageId: 10, revId: 400, timestamp: '2026-11-04T10:00:00Z', sha1: 'abc' }
];

describe('Sync: reading an export of the site', function() {
  let tempDir;
  const write = (name, content) => {
    const file = path.join(tempDir, name);
    fs.writeFileSync(file, content);
    return file;
  };

  beforeEach(function() {
    tempDir = makeTempDir('export');
  });

  afterEach(function() {
    removeDir(tempDir);
  });

  it('should read the site and the latest revision of every page', async function() {
    const result = await readExport(write('export.xml', exportXml({ pages: SAMPLE_PAGES })));
    expect(result.siteinfo).to.deep.equal({
      sitename: 'המכלול',
      dbname: 'hamichlol_main-mw_',
      base: SITE_BASE,
      generator: 'MediaWiki 1.46.4'
    });
    expect(result.pages).to.deep.equal(EXPECTED_PAGES);
  });

  it('should read a file compressed with gzip', async function() {
    const result = await readExport(write('export.xml.gz', zlib.gzipSync(exportXml({ pages: SAMPLE_PAGES }))));
    expect(result.pages).to.deep.equal(EXPECTED_PAGES);
  });

  it('should read the same, whatever pieces the file arrives in', function() {
    const xml = `<?xml version="1.0"?>\n<!-- a <comment> -->\n${exportXml({ pages: SAMPLE_PAGES })}`;
    for (const size of [1, 2, 3, 7, 64]) {
      const parser = new ExportParser();
      for (let at = 0; at < xml.length; at += size) {
        parser.write(xml.slice(at, at + size));
      }
      expect(parser.end().pages, `pieces of ${size}`).to.deep.equal(EXPECTED_PAGES);
    }
  });

  it('should not keep the page texts', function() {
    const parser = new ExportParser();
    const long = 'א'.repeat(100000);
    parser.write(exportXml({ pages: [{ title: 'ארוך', id: 1, revisions: [{ id: 1, timestamp: '2026-11-01T00:00:00Z', text: long }] }] }).slice(0, -30));
    // Nothing of the text is carried between pieces
    expect(parser.rest.length).to.be.below(100);
  });

  it('should decode the XML entities in titles', function() {
    expect(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#x27; &unknown;')).to.equal('a & b <c> "d" \'e\' &unknown;');
  });

  it('should refuse a file that is not a MediaWiki export', async function() {
    const error = await readExport(write('other.xml', '<html><body>שלום</body></html>')).catch(e => e);
    expect(error.message).to.include('אינו ייצוא XML של מדיה־ויקי');
    const empty = await readExport(write('empty.xml', '')).catch(e => e);
    expect(empty.message).to.include('אינו ייצוא XML של מדיה־ויקי');
  });

  it('should refuse a file that was cut off', async function() {
    const xml = exportXml({ pages: SAMPLE_PAGES });
    const error = await readExport(write('cut.xml', xml.slice(0, xml.length / 2))).catch(e => e);
    expect(error.message).to.include('נקטע');
  });

  it('should refuse compression it cannot read, and a file that is not there', async function() {
    const bzip = await readExport(write('export.xml.bz2', Buffer.from('BZh91AY&SY'))).catch(e => e);
    expect(bzip.message).to.include('bzip2');
    const missing = await readExport(path.join(tempDir, 'missing.xml')).catch(e => e);
    expect(missing.message).to.include('לא ניתן לקרוא את הקובץ');
  });
});

describe('Sync: checking where an export came from', function() {
  const siteinfo = (base, generator = 'MediaWiki 1.46.4') => ({ base, generator });

  it('should accept the site, from the same branch of MediaWiki or an older one', function() {
    expect(checkSource(siteinfo(SITE_BASE), '1.46.2')).to.equal('1.46.4');
    expect(checkSource(siteinfo('https://hamichlol.org.il/x', 'MediaWiki 1.45.1'), '1.46.2')).to.equal('1.45.1');
    expect(checkSource(siteinfo(SITE_BASE, 'MediaWiki 1.46.0-wmf.3'), '1.46.2')).to.equal('1.46.0');
  });

  it('should refuse an export of another site', function() {
    expect(() => checkSource(siteinfo('https://he.wikipedia.org/wiki/x'), '1.46.2')).to.throw('he.wikipedia.org');
    expect(() => checkSource(siteinfo(undefined), '1.46.2')).to.throw('לא יוצא מאתר המכלול');
  });

  it('should refuse an export of a newer branch of MediaWiki, or of no known one', function() {
    expect(() => checkSource(siteinfo(SITE_BASE, 'MediaWiki 1.47.0'), '1.46.2')).to.throw('יש לשדרג');
    expect(() => checkSource(siteinfo(SITE_BASE, 'MediaWiki 2.0.0'), '1.46.2')).to.throw('יש לשדרג');
    expect(() => checkSource(siteinfo(SITE_BASE, 'Something'), '1.46.2')).to.throw('גרסת מדיה־ויקי');
    expect(generatorVersion('MediaWiki 1.46')).to.equal('1.46');
  });
});

describe('Sync: the state kept between runs', function() {
  let tempDir;

  beforeEach(function() {
    tempDir = makeTempDir('sync-state');
  });

  afterEach(function() {
    removeDir(tempDir);
  });

  it('should start empty, and keep what is written', function() {
    expect(syncState.readState(tempDir)).to.deep.equal({ imports: [], pending: null, lastBackgroundError: null });
    syncState.updateState(tempDir, state => {
      state.pending = { refreshLinks: true };
    });
    expect(syncState.readState(tempDir).pending).to.deep.equal({ refreshLinks: true });
    expect(fs.readdirSync(tempDir)).to.deep.equal([syncState.STATE_FILE]);
  });

  it('should set a damaged state file aside instead of failing', function() {
    fs.writeFileSync(path.join(tempDir, syncState.STATE_FILE), '{"imports": [');
    expect(syncState.readState(tempDir).imports).to.deep.equal([]);
    expect(fs.existsSync(path.join(tempDir, `${syncState.STATE_FILE}.damaged`))).to.be.true;
  });

  it('should keep the newest revision recorded for every page', function() {
    expect(syncState.recordPages(tempDir, [
      { title: 'א', revId: 10, timestamp: '2026-11-01T00:00:00Z' },
      { title: 'ב', revId: 20, timestamp: '2026-11-02T00:00:00Z' }
    ])).to.deep.equal({ added: 2, updated: 0 });
    expect(syncState.recordPages(tempDir, [
      // Newer, older, the same, and new
      { title: 'א', revId: 11, timestamp: '2026-11-03T00:00:00Z' },
      { title: 'ב', revId: 19, timestamp: '2026-11-01T00:00:00Z' },
      { title: 'ג', revId: 30, timestamp: '2026-11-01T00:00:00Z' }
    ])).to.deep.equal({ added: 1, updated: 1 });
    expect(syncState.readPages(tempDir)).to.deep.equal({
      'א': { rev: 11, timestamp: '2026-11-03T00:00:00Z' },
      'ב': { rev: 20, timestamp: '2026-11-02T00:00:00Z' },
      'ג': { rev: 30, timestamp: '2026-11-01T00:00:00Z' }
    });
  });

  it('should keep the SHA-1 of the revision recorded, and add it to a record of the same revision without one', function() {
    syncState.recordPages(tempDir, [{ title: 'א', revId: 10, timestamp: '2026-11-01T00:00:00Z' }]);
    expect(syncState.recordPages(tempDir, [
      { title: 'א', revId: 10, timestamp: '2026-11-01T00:00:00Z', sha1: 'abc' },
      { title: 'ב', revId: 20, timestamp: '2026-11-02T00:00:00Z', sha1: 'def' }
    ])).to.deep.equal({ added: 1, updated: 0 });
    // Another revision of the same time does not change it
    syncState.recordPages(tempDir, [{ title: 'א', revId: 9, timestamp: '2026-11-01T00:00:00Z', sha1: 'xyz' }]);
    expect(syncState.readPages(tempDir)).to.deep.equal({
      'א': { rev: 10, timestamp: '2026-11-01T00:00:00Z', sha1: 'abc' },
      'ב': { rev: 20, timestamp: '2026-11-02T00:00:00Z', sha1: 'def' }
    });
  });
});

describe('Sync: background work', function() {
  const { pageRanges, refreshProcessCount } = background._internal;

  it('should split the page ids into ranges of about the same size', function() {
    expect(pageRanges(10, 4)).to.deep.equal([[1, 3], [4, 6], [7, 9], [10, 10]]);
    expect(pageRanges(2, 4)).to.deep.equal([[1, 1], [2, 2]]);
    expect(pageRanges(100, 1)).to.deep.equal([[1, 100]]);
  });

  it('should mark as changed the pages that use imported templates and modules, whatever their titles', function() {
    const { touchStatements, mediaWikiTimestamp } = background._internal;
    expect(mediaWikiTimestamp(new Date(Date.UTC(2026, 11, 2, 14, 30, 5)))).to.equal('20261202143005');
    const [statement] = touchStatements([[10, "מידע_'; DROP TABLE page; --"], [828, 'Navbox']], '20261202143005');
    expect(statement).to.equal(
      "UPDATE /*_*/page SET page_touched = '20261202143005' WHERE page_id IN (SELECT tl_from FROM /*_*/templatelinks " +
      'JOIN /*_*/linktarget ON lt_id = tl_target_id WHERE ' +
      `(lt_namespace = 10 AND lt_title = X'${Buffer.from("מידע_'; DROP TABLE page; --").toString('hex')}') OR ` +
      `(lt_namespace = 828 AND lt_title = X'${Buffer.from('Navbox').toString('hex')}'));`);
    // In batches, one statement a line
    const many = touchStatements(Array.from({ length: 1201 }, (unused, index) => [10, `T${index}`]));
    expect(many).to.have.lengthOf(3);
    for (const line of many) {
      expect(line).to.not.include('\n');
    }
  });

  it('should list the imported templates and modules as the database names them', function() {
    expect(transcludedTitles([
      { title: 'תבנית:מידע & עוד', ns: 10 },
      { title: 'יחידה:Navbox/תצורה', ns: 828 },
      { title: 'ירושלים', ns: 0 },
      { title: 'קטגוריה:ערים', ns: 14 }
    ])).to.deep.equal([[10, 'מידע_&_עוד'], [828, 'Navbox/תצורה']]);
  });

  it('should leave one core to the wiki, and run at most four processes', function() {
    expect(refreshProcessCount(1)).to.equal(1);
    expect(refreshProcessCount(2)).to.equal(1);
    expect(refreshProcessCount(4)).to.equal(3);
    expect(refreshProcessCount(16)).to.equal(4);
  });
});

describe('Sync: importing an export into the wiki', function() {
  this.timeout(30000);

  let tempDir;
  let restoreEnv;
  let exportFile;

  const maintenanceLog = () => readLines(path.join(serverManager.getPaths().mediaWikiPath, 'maintenance.log')).map(line => JSON.parse(line));
  const scripts = () => maintenanceLog().map(entry => entry.script);
  const state = () => syncState.readState(tempDir);
  const settle = () => waitFor(() => !background.isRunning(), 10000);

  async function createInstalledWiki() {
    const paths = serverManager.getPaths();
    installFakeProgram(paths.phpExe, FAKE_PHP);
    fs.writeFileSync(paths.phpIni, '');
    installFakeProgram(path.join(paths.mariadbDir, 'bin', 'mariadbd.exe'), FAKE_DB_SERVER);
    installFakeProgram(path.join(paths.mariadbDir, 'bin', 'mariadb-install-db.exe'), FAKE_DB_SERVER);
    fs.mkdirSync(path.join(paths.dbDataDir, 'mysql'), { recursive: true });
    const mw = paths.mediaWikiPath;
    for (const dir of ['maintenance', 'includes', 'cache']) {
      fs.mkdirSync(path.join(mw, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(mw, 'index.php'), '<?php');
    fs.writeFileSync(path.join(mw, 'maintenance', 'install.php'), '');
    fs.writeFileSync(path.join(mw, 'maintenance', 'run.php'), '');
    fs.writeFileSync(path.join(mw, 'includes', 'Defines.php'), `<?php\ndefine( 'MW_VERSION', '${DOWNLOADS.mediawiki.version}' );\n`);
    await serverManager.installMediaWiki(VALID_CONFIG);
  }

  before(function() {
    if (!CAN_RUN_FAKE_PROGRAMS) {
      this.skip();
    }
  });

  after(function() {
    process.env.DEV_MODE = 'true';
  });

  beforeEach(async function() {
    restoreEnv = setEnv({ DEV_MODE: 'false', HAMICHLOL_USE_SYSTEM: 'false' });
    tempDir = makeTempDir('sync-import');
    serverManager.setDataPath(tempDir);
    await createInstalledWiki();
    // Hebrew letters in the name: it must not reach PHP (see openForImport)
    exportFile = path.join(tempDir, 'ייצוא.xml');
    fs.writeFileSync(exportFile, exportXml({ pages: SAMPLE_PAGES }));
  });

  afterEach(async function() {
    await serverManager.stopServers();
    for (const name of ['FAKE_PHP_FAIL_SCRIPT', 'FAKE_PHP_HANG_SCRIPT', 'FAKE_PHP_MAX_PAGE_ID']) {
      delete process.env[name];
    }
    restoreEnv();
    removeDir(tempDir);
  });

  it('should refuse to import while the servers do not run', async function() {
    const error = await importExportFile(exportFile).catch(e => e);
    expect(error.message).to.include('יש להפעיל את השרתים');
  });

  it('should import the file, record its revisions and fill the links in the background', async function() {
    await serverManager.startServers();
    const settingsTime = fs.statSync(serverManager.getPaths().localSettings).mtimeMs;
    const progress = [];

    const result = await importExportFile(exportFile, { onProgress: text => progress.push(text) });
    expect(result).to.deep.equal({ pages: 4, added: 4, updated: 0, version: '1.46.4' });
    expect(progress[0]).to.equal('קורא את הקובץ...');

    // After a look for local edits waiting to be uploaded (see outbox.test.js)
    const importRun = maintenanceLog().find(entry => entry.script === 'importDump');
    expect(maintenanceLog()[0].script).to.equal('sql');
    expect(importRun.args).to.deep.equal(['--no-updates', '--no-local-users']);
    // Read from its standard input, not by the file's name
    expect(importRun.input).to.equal(fs.readFileSync(exportFile, 'utf8'));
    expect(importRun.dbPort).to.equal(String(serverManager.getStatus().mysqlPort));
    // Everything else is left to the background, recorded before the import
    // (see below), so that none of it is lost when the app closes
    expect(syncState.readPages(tempDir)['תבנית:מידע & עוד']).to.deep.equal({ rev: 200, timestamp: '2026-11-02T10:00:00Z', sha1: 'abc' });
    expect(state().imports).to.have.lengthOf(1);
    expect(state().imports[0]).to.include({ file: 'ייצוא.xml', generator: 'MediaWiki 1.46.4', pages: 4 });
    // Cached pages are thrown away
    expect(fs.statSync(serverManager.getPaths().localSettings).mtimeMs).to.be.at.least(settingsTime);

    expect(await settle()).to.be.true;
    const refreshRuns = maintenanceLog().filter(entry => entry.script === 'refreshLinks').map(entry => entry.args);
    expect(refreshRuns).to.have.lengthOf(background._internal.pageRanges(10, background._internal.refreshProcessCount()).length);
    for (const args of refreshRuns) {
      expect(args.slice(0, 2)).to.deep.equal(['--touched-only', '-e']);
    }
    // The ranges cover all page ids, 1 to MAX(page_id)
    expect(refreshRuns.map(args => [Number(args[3]), Number(args[2])]).sort((a, b) => a[0] - b[0]))
      .to.deep.equal(background._internal.pageRanges(10, background._internal.refreshProcessCount()));
    // The page is told what is left to do, not which templates
    expect(background.getStatus().pending).to.equal(null);
    // First the pages that use the imported template are marked as changed
    const touch = maintenanceLog().find(entry => entry.script === 'sql' && /UPDATE/.test(entry.file || ''));
    expect(touch.file).to.include(`lt_title = X'${Buffer.from('מידע_&_עוד').toString('hex')}'`);
    expect(maintenanceLog().indexOf(touch)).to.be.below(maintenanceLog().findIndex(entry => entry.script === 'refreshLinks'));
    // Then in order: recent changes, links, page counts (by the links), search
    const order = scripts().filter(name => name !== 'sql' && name !== 'importDump');
    const firstOf = name => order.indexOf(name);
    expect(firstOf('rebuildrecentchanges')).to.equal(0);
    expect(firstOf('initSiteStats')).to.be.above(order.lastIndexOf('refreshLinks'));
    expect(firstOf('rebuildtextindex')).to.be.above(firstOf('initSiteStats'));
    expect(maintenanceLog().find(entry => entry.script === 'initSiteStats').args).to.deep.equal(['--update']);
    expect(state().pending).to.be.null;
    // The temporary query files are gone
    expect(fs.readdirSync(tempDir).filter(name => name.endsWith('.sql'))).to.deep.equal([]);
  });

  it('should import a file compressed with gzip, unpacked', async function() {
    await serverManager.startServers();
    const gz = path.join(tempDir, 'export.xml.gz');
    fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(exportFile)));
    await importExportFile(gz);
    expect(maintenanceLog().find(entry => entry.script === 'importDump').input).to.equal(fs.readFileSync(exportFile, 'utf8'));
  });

  it('should refuse an export of another site before importing anything', async function() {
    await serverManager.startServers();
    fs.writeFileSync(exportFile, exportXml({ base: 'https://he.wikipedia.org/wiki/x', pages: SAMPLE_PAGES }));
    const error = await importExportFile(exportFile).catch(e => e);
    expect(error.message).to.include('לא יוצא מאתר המכלול');
    expect(maintenanceLog()).to.deep.equal([]);
    expect(state().pending).to.be.null;
  });

  it('should refuse to import while synchronisation is blocked', async function() {
    await serverManager.startServers();
    require('../src/wiki-settings').writeSchemaFailure(serverManager.getPaths().mediaWikiPath, 'broken');
    const error = await importExportFile(exportFile).catch(e => e);
    expect(error.message).to.include('הסנכרון');
    expect(maintenanceLog()).to.deep.equal([]);
  });

  it('should report a failed import with the end of its output, and record no revisions', async function() {
    await serverManager.startServers();
    process.env.FAKE_PHP_FAIL_SCRIPT = 'importDump';
    const error = await importExportFile(exportFile).catch(e => e);
    expect(error.message).to.include('ייבוא הדפים (importDump.php) נכשל');
    expect(error.message).to.include('Fake importDump error: something broke');
    expect(syncState.readPages(tempDir)).to.deep.equal({});
    // Pages it did import still get their links later
    expect(state().pending).to.include({ recentChanges: true, refreshLinks: true, siteStats: true, searchIndex: true });
  });

  it('should hold back background work that failed until the servers start again', async function() {
    await serverManager.startServers();
    process.env.FAKE_PHP_FAIL_SCRIPT = 'rebuildtextindex';
    await importExportFile(exportFile);
    expect(await settle()).to.be.true;

    expect(state().pending).to.include({ recentChanges: false, refreshLinks: false, siteStats: false, searchIndex: true });
    expect(state().lastBackgroundError).to.include({ phase: 'searchIndex' });
    expect(state().lastBackgroundError.message).to.include('something broke');
    const runs = scripts().filter(name => name === 'rebuildtextindex').length;
    background.start();
    expect(background.isRunning()).to.be.false;

    delete process.env.FAKE_PHP_FAIL_SCRIPT;
    await serverManager.stopServers();
    await serverManager.startServers();
    background.start();
    expect(await settle()).to.be.true;
    expect(scripts().filter(name => name === 'rebuildtextindex').length).to.equal(runs + 1);
    expect(state().pending).to.be.null;
    expect(state().lastBackgroundError).to.be.null;
  });

  it('should stop the background work before the servers stop, and go on at the next start', async function() {
    await serverManager.startServers();
    process.env.FAKE_PHP_HANG_SCRIPT = 'refreshLinks';
    await importExportFile(exportFile);
    expect(await waitFor(() => scripts().includes('refreshLinks'))).to.be.true;
    expect(background.getStatus().phase).to.equal('refreshLinks');
    expect(background.getStatus().pending).to.include({ refreshLinks: true }).and.to.not.have.property('templates');
    // Below the wiki's own server
    const running = maintenanceLog().filter(entry => entry.script === 'refreshLinks');
    expect(running.length).to.be.above(0);
    for (const entry of running) {
      expect(require('os').getPriority(entry.pid)).to.equal(require('os').constants.priority.PRIORITY_BELOW_NORMAL);
    }

    await serverManager.stopServers();
    expect(background.isRunning()).to.be.false;
    expect(state().pending).to.include({ refreshLinks: true });
    expect(state().lastBackgroundError).to.be.null;

    delete process.env.FAKE_PHP_HANG_SCRIPT;
    await serverManager.startServers();
    background.start();
    expect(await settle()).to.be.true;
    expect(state().pending).to.be.null;
  });

  it('should stop an import in progress before the servers stop', async function() {
    await serverManager.startServers();
    process.env.FAKE_PHP_HANG_SCRIPT = 'importDump';
    const importing = importExportFile(exportFile).catch(e => e);
    expect(await waitFor(() => scripts().includes('importDump'))).to.be.true;

    await serverManager.stopServers();
    const error = await importing;
    expect(error).to.be.an('error');
    expect(error.message).to.include('ייבוא הדפים (importDump.php) נכשל');
    expect(serverManager.getStatus().running).to.be.false;
    // The pages it may have imported still get their links at the next start
    expect(state().pending).to.include({ refreshLinks: true });
    expect(syncState.readPages(tempDir)).to.deep.equal({});
  });

  it('should still count the pages and list the recent changes after the app closed right after the import', async function() {
    await serverManager.startServers();
    process.env.FAKE_PHP_HANG_SCRIPT = 'rebuildrecentchanges';
    await importExportFile(exportFile);
    expect(await waitFor(() => scripts().includes('rebuildrecentchanges'))).to.be.true;
    // As closing the app does
    await serverManager.stopServers();
    expect(state().pending).to.include({ recentChanges: true, siteStats: true });

    delete process.env.FAKE_PHP_HANG_SCRIPT;
    await serverManager.startServers();
    background.start();
    expect(await settle()).to.be.true;
    expect(scripts().filter(name => name === 'rebuildrecentchanges')).to.have.lengthOf(2);
    expect(scripts()).to.include('initSiteStats');
    expect(state().pending).to.be.null;
  });

  it('should stop an import the app left running when it died, before the database at the next start', async function() {
    // A separate process plays the app: it starts the servers and an import that
    // hangs, and is killed
    const { spawn } = require('child_process');
    const script = `
      process.env.DEV_MODE = 'false';
      process.env.HAMICHLOL_USE_SYSTEM = 'false';
      process.env.FAKE_PHP_HANG_SCRIPT = 'importDump';
      const serverManager = require(${JSON.stringify(require.resolve('../src/server-manager'))});
      const packages = require(${JSON.stringify(require.resolve('../src/sync/packages'))});
      serverManager.setDataPath(${JSON.stringify(tempDir)});
      serverManager.startServers().then(() => packages.importExportFile(${JSON.stringify(exportFile)})).catch(error => console.error(error.message));
    `;
    const app = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
    try {
      expect(await waitFor(() => scripts().includes('importDump'), 15000)).to.be.true;
      expect(await waitFor(() => {
        const state = JSON.parse(fs.readFileSync(serverManager.getPaths().runStateFile, 'utf8'));
        return Array.isArray(state.maintenance) && state.maintenance.length === 1;
      })).to.be.true;
    } finally {
      app.kill('SIGKILL');
    }
    await waitFor(() => !isAlive(app.pid));
    const left = JSON.parse(fs.readFileSync(serverManager.getPaths().runStateFile, 'utf8'));
    const importPid = left.maintenance[0].pid;
    expect(isAlive(importPid)).to.be.true;

    await serverManager.cleanupStaleProcesses();

    expect(await waitFor(() => !isAlive(importPid))).to.be.true;
    expect(await waitFor(() => !isAlive(left.mysql.pid))).to.be.true;
    expect(fs.existsSync(serverManager.getPaths().runStateFile)).to.be.false;
  });

  it('should do nothing in the background for a wiki without pages', async function() {
    await serverManager.startServers();
    process.env.FAKE_PHP_MAX_PAGE_ID = 'none';
    syncState.updateState(tempDir, s => {
      s.pending = { refreshLinks: true, searchIndex: false };
    });
    background.start();
    expect(await settle()).to.be.true;
    expect(scripts()).to.deep.equal(['sql']);
    expect(state().pending).to.be.null;
  });
});
