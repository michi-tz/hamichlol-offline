// The local edits waiting to be uploaded (src/sync/outbox.js): finding them in
// the local wiki, fixing the site's revision each was made on, marking
// conflicts, and uploading them to the site. The local wiki is the fake PHP's,
// whose pages and revisions a test writes to the file in FAKE_PHP_WIKI (see
// test/fixtures/fake-php.js); the site is test/fixtures/fake-site.js.

const { describe, it, before, after, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');

const {
  FAKE_PHP,
  FAKE_DB_SERVER,
  CAN_RUN_FAKE_PROGRAMS,
  VALID_CONFIG,
  makeTempDir,
  removeDir,
  installFakeProgram,
  readLines,
  setEnv
} = require('./helpers');
const { DOWNLOADS } = require('../src/versions');
const serverManager = require('../src/server-manager');
const syncState = require('../src/sync/state');
const { importExportFile } = require('../src/sync/packages');
const background = require('../src/sync/background');
const outbox = require('../src/sync/outbox');
const account = require('../src/sync/account');
const remote = require('../src/sync/remote-api');
const { startFakeSite } = require('./fixtures/fake-site');

const EXPERIMENTS = 'משתמש:מוטי בוט/ניסויים';

// The local wiki: four pages edited here (one created here, one on a base the
// app knows nothing of), and one only imported
function sampleWiki() {
  return {
    pages: [
      { id: 1, ns: 0, title: 'ירושלים', latest: 101 },
      { id: 2, ns: 0, title: 'טיוטה_חדשה', latest: 200 },
      { id: 3, ns: 2, title: 'מוטי_בוט/ניסויים', latest: 301 },
      { id: 4, ns: 0, title: 'לא_נערך', latest: 400 },
      { id: 5, ns: 0, title: 'בסיס_לא_ידוע', latest: 501 }
    ],
    revisions: [
      { id: 100, page: 1, parent: 0, timestamp: '20261101100000', local: false, text: 'מהאתר' },
      { id: 101, page: 1, parent: 100, timestamp: '20261205100000', local: true, comment: 'תיקון קטן', text: 'עריכה מקומית' },
      { id: 200, page: 2, parent: 0, timestamp: '20261205110000', local: true, comment: 'דף חדש', text: 'דף שנכתב כאן' },
      { id: 300, page: 3, parent: 0, timestamp: '20261102100000', local: false, text: 'ניסוי באתר' },
      { id: 301, page: 3, parent: 300, timestamp: '20261205120000', local: true, comment: 'ניסוי', text: 'ניסוי מקומי' },
      { id: 400, page: 4, parent: 0, timestamp: '20261103100000', local: false, text: 'כמו באתר' },
      { id: 500, page: 5, parent: 0, timestamp: '20261104100000', local: false, text: 'לא ידוע' },
      { id: 501, page: 5, parent: 500, timestamp: '20261205130000', local: true, comment: '', text: 'עריכה על בסיס לא ידוע' }
    ]
  };
}

// What sync-pages.json records for the sample (page 5: another revision of the site)
const SAMPLE_RECORDS = {
  'ירושלים': { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
  [EXPERIMENTS]: { rev: 7000, timestamp: '2026-11-02T10:00:00Z' },
  'לא נערך': { rev: 8000, timestamp: '2026-11-03T10:00:00Z' },
  'בסיס לא ידוע': { rev: 9001, timestamp: '2026-11-04T12:00:00Z' }
};

// Electron's safeStorage, as account.test.js has it
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(`enc:${Buffer.from(text).toString('hex')}`),
  decryptString: buffer => Buffer.from(buffer.toString().replace(/^enc:/, ''), 'hex').toString()
};

describe('Sync: local edits waiting to be uploaded', function() {
  this.timeout(30000);

  let tempDir;
  let restoreEnv;
  let wikiFile;
  let wiki;
  let site;

  const writeWiki = () => fs.writeFileSync(wikiFile, JSON.stringify(wiki));
  const revision = id => wiki.revisions.find(entry => entry.id === id);
  const page = id => wiki.pages.find(entry => entry.id === id);
  // A revision made here (or imported, local: false) on top of page `pageId`
  function addRevision(pageId, fields) {
    const top = page(pageId);
    wiki.revisions.push({ page: pageId, parent: top.latest, local: true, comment: '', text: '', ...fields });
    top.latest = fields.id;
    writeWiki();
  }
  const entries = () => syncState.readOutbox(tempDir).entries;
  const maintenanceLog = () => readLines(path.join(serverManager.getPaths().mediaWikiPath, 'maintenance.log')).map(line => JSON.parse(line));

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

  async function login() {
    account.configure({
      dataPath: () => tempDir,
      safeStorage,
      // The user's browser approves, and comes back to the app
      openExternal: async url => {
        fetch(url, { redirect: 'follow' }).catch(() => {});
      },
      canReachSite: () => true
    });
    await account.login();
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
    tempDir = makeTempDir('outbox');
    wikiFile = path.join(tempDir, 'fake-wiki.json');
    wiki = sampleWiki();
    writeWiki();
    site = await startFakeSite();
    restoreEnv = setEnv({
      DEV_MODE: 'false',
      HAMICHLOL_USE_SYSTEM: 'false',
      FAKE_PHP_WIKI: wikiFile,
      HAMICHLOL_SITE_URL: site.url,
      HAMICHLOL_OAUTH_CLIENT_ID: site.clientId
    });
    remote.setFetch((...args) => fetch(...args));
    serverManager.setDataPath(tempDir);
    await createInstalledWiki();
    fs.writeFileSync(path.join(tempDir, syncState.PAGES_FILE), JSON.stringify(SAMPLE_RECORDS));
    await serverManager.startServers();
  });

  afterEach(async function() {
    outbox.configure({ editTag: outbox.EDIT_TAG });
    await serverManager.stopServers();
    await site.close();
    remote.setFetch((...args) => fetch(...args));
    restoreEnv();
    removeDir(tempDir);
  });

  describe('finding them', function() {
    it('should find the pages edited here, with the site\'s revision each was made on', async function() {
      await outbox.scan();

      expect(entries()['ירושלים']).to.deep.include({
        title: 'ירושלים',
        ns: 0,
        pageId: 1,
        localRev: 101,
        localTimestamp: '2026-12-05T10:00:00Z',
        summary: 'תיקון קטן',
        base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        baseUnknown: false,
        status: 'pending',
        conflict: null
      });
      // Made here: a new page, which goes up only where the site has none
      expect(entries()['טיוטה חדשה']).to.deep.include({ base: null, baseUnknown: false, status: 'pending' });
      // Titles named as the site names them
      expect(entries()[EXPERIMENTS]).to.deep.include({ ns: 2, base: { rev: 7000, timestamp: '2026-11-02T10:00:00Z' } });
      // The revision before it is not the one recorded: never sent as it is
      expect(entries()['בסיס לא ידוע']).to.deep.include({ base: null, baseUnknown: true, status: 'conflict', conflict: 'baseUnknown' });
      expect(entries()).to.not.have.property('לא נערך');

      const status = outbox.getStatus();
      expect(status).to.include({ pending: 3, conflicts: 1, busy: null, problem: null });
      expect(status.entries.find(entry => entry.title === 'בסיס לא ידוע').conflictMessage).to.include('לא ידוע');
      // Through sql.php, from a file of its own that is gone
      const query = maintenanceLog().find(entry => entry.script === 'sql');
      expect(query.file).to.include('actor_user IS NOT NULL');
      expect(fs.readdirSync(tempDir).filter(name => name.endsWith('.sql'))).to.deep.equal([]);
    });

    it('should not take MediaWiki\'s own users, or imported authors, for the user', function() {
      const statement = outbox._internal.scanStatement([]);
      // The imported revisions' external actors have no local user
      expect(statement).to.include('a.actor_user IS NOT NULL');
      expect(statement).to.include(`X'${Buffer.from('127.0.0.1').toString('hex')}'`);
      expect(statement).to.include(`NOT IN (X'${Buffer.from('MediaWiki default').toString('hex')}'`);
      // One statement, on one line (sql.php ends a statement at a line's ";")
      expect(statement.split('\n')).to.have.lengthOf(1);
      expect(statement.endsWith(';')).to.be.true;
      expect(outbox._internal.scanStatement([3, 'x; DROP TABLE page', 7])).to.include('WHERE p.page_id IN (3, 7);');
    });

    it('should keep the base of the first edit when the page is edited again', async function() {
      await outbox.scan();
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'עוד תיקון', text: 'עריכה מקומית שנייה' });

      await outbox.scan();

      expect(entries()['ירושלים']).to.deep.include({
        localRev: 102,
        localTimestamp: '2026-12-06T10:00:00Z',
        summary: 'עוד תיקון',
        base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        status: 'pending'
      });
    });

    it('should mark a conflict when an import brings a revision of the site older than the edit, and keep the base', async function() {
      await outbox.scan();
      // As importDump.php puts an older revision in: under the local edit, which
      // stays the page's current revision; and the record moves to it
      wiki.revisions.push({ id: 103, page: 1, parent: 100, timestamp: '20261203100000', local: false, text: 'מהאתר, מאוחר יותר' });
      writeWiki();
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5001, timestamp: '2026-12-03T10:00:00Z' }]);

      await outbox.scan();

      expect(entries()['ירושלים']).to.deep.include({
        localRev: 101,
        base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        status: 'conflict',
        conflict: 'siteRevisionImported'
      });
      // Edited again: still a conflict, still on the same base
      addRevision(1, { id: 104, timestamp: '20261206100000', text: 'עוד' });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 104, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' }, conflict: 'siteRevisionImported' });
    });

    it('should mark a conflict when an import brings a revision of the site newer than the edit, which then shows', async function() {
      await outbox.scan();
      addRevision(1, { id: 105, local: false, timestamp: '20261206100000', text: 'מהאתר, אחרי העריכה' });
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5002, timestamp: '2026-12-06T10:00:00Z' }]);

      await outbox.scan();

      // The edit is kept: its text is still in the page's history
      expect(entries()['ירושלים']).to.deep.include({ localRev: 101, status: 'conflict', conflict: 'newerImported' });
      expect(outbox.getStatus()).to.include({ conflicts: 2 });
    });

    it('should mark a conflict when the site\'s page of a page made here is imported', async function() {
      await outbox.scan();
      syncState.recordPages(tempDir, [{ title: 'טיוטה חדשה', revId: 6000, timestamp: '2026-12-01T10:00:00Z' }]);
      await outbox.scan();
      expect(entries()['טיוטה חדשה']).to.deep.include({ base: null, status: 'conflict', conflict: 'siteRevisionImported' });
    });

    it('should not move the base of an edit first seen before an import', async function() {
      await outbox.scan();
      // The import's record of the page changes; the base is not read again
      syncState.recordPages(tempDir, [{ title: EXPERIMENTS, revId: 7005, timestamp: '2026-12-04T10:00:00Z' }]);
      await outbox.scan();
      expect(entries()[EXPERIMENTS]).to.deep.include({ base: { rev: 7000, timestamp: '2026-11-02T10:00:00Z' }, status: 'conflict' });
    });

    it('should drop an edit whose page was deleted here', async function() {
      await outbox.scan();
      wiki.pages = wiki.pages.filter(entry => entry.id !== 2);
      writeWiki();
      await outbox.scan();
      expect(entries()).to.not.have.property('טיוטה חדשה');
      expect(entries()).to.have.property('ירושלים');
    });

    it('should find nothing to do in a wiki without local edits, without asking the local API', async function() {
      wiki.revisions = wiki.revisions.map(entry => ({ ...entry, local: false }));
      writeWiki();
      await outbox.scan();
      expect(entries()).to.deep.equal({});
      expect(fs.existsSync(path.join(tempDir, syncState.OUTBOX_FILE))).to.be.false;
    });

    it('should say why a scan failed, until one succeeds', async function() {
      wiki.failScan = true;
      writeWiki();
      const error = await outbox.scan().catch(e => e);
      expect(error.message).to.include('Table \'mw_actor\' is broken');
      expect(outbox.getStatus().problem).to.include('לא ניתן לבדוק');
      delete wiki.failScan;
      writeWiki();
      await outbox.scan();
      expect(outbox.getStatus().problem).to.be.null;
    });

    it('should do nothing while the servers do not run', async function() {
      await serverManager.stopServers();
      await outbox.scan();
      expect(entries()).to.deep.equal({});
    });
  });

  describe('around an import', function() {
    const SITE_BASE = 'https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99';
    const exportOf = (title, revId, timestamp) => `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <base>${SITE_BASE}</base>
    <generator>MediaWiki 1.46.4</generator>
  </siteinfo>
  <page>
    <title>${title}</title>
    <ns>0</ns>
    <id>7</id>
    <revision>
      <id>${revId}</id>
      <timestamp>${timestamp}</timestamp>
      <contributor><username>עורך</username><id>5</id></contributor>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text xml:space="preserve">טקסט</text>
      <sha1>abc</sha1>
    </revision>
  </page>
</mediawiki>
`;

    afterEach(async function() {
      await background.stop();
    });

    it('should look for local edits before the import, and mark the conflicts it makes after it', async function() {
      const file = path.join(tempDir, 'export.xml');
      fs.writeFileSync(file, exportOf('ירושלים', 5003, '2026-12-03T10:00:00Z'));
      const progress = [];

      await importExportFile(file, { onProgress: text => progress.push(text) });

      const scripts = maintenanceLog().map(entry => entry.script);
      expect(scripts.slice(0, 3)).to.deep.equal(['sql', 'importDump', 'sql']);
      expect(maintenanceLog()[0].file.startsWith(outbox._internal.SCAN_MARKER)).to.be.true;
      expect(progress).to.include('בודק אם יש עריכות מקומיות שממתינות להעלאה...');
      // Seen before the import, on the base recorded then
      expect(entries()['ירושלים']).to.deep.include({ base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' }, status: 'conflict', conflict: 'siteRevisionImported' });
      expect(syncState.readPages(tempDir)['ירושלים']).to.deep.equal({ rev: 5003, timestamp: '2026-12-03T10:00:00Z' });
    });

    it('should not import without knowing the local edits', async function() {
      wiki.failScan = true;
      writeWiki();
      const file = path.join(tempDir, 'export.xml');
      fs.writeFileSync(file, exportOf('ירושלים', 5003, '2026-12-03T10:00:00Z'));

      const error = await importExportFile(file).catch(e => e);

      expect(error.message).to.include('הייבוא לא התחיל');
      expect(error.message).to.include('mw_actor');
      expect(maintenanceLog().map(entry => entry.script)).to.deep.equal(['sql']);
      expect(syncState.readPages(tempDir)).to.deep.equal(SAMPLE_RECORDS);
      expect(syncState.readState(tempDir).pending).to.be.null;
    });
  });

  describe('uploading them', function() {
    beforeEach(async function() {
      await login();
      site.pages = {
        'ירושלים': { revid: 5000, timestamp: '2026-11-01T10:00:00Z', text: 'מהאתר' },
        [EXPERIMENTS]: { revid: 7000, timestamp: '2026-11-02T10:00:00Z', text: 'ניסוי באתר' }
      };
    });

    it('should send the edit on its base, and take the site\'s new revision as the base of the next one', async function() {
      const results = await outbox.upload(['ירושלים']);

      expect(results).to.deep.equal([{ title: 'ירושלים', result: 'uploaded', siteRev: 1000, nochange: false }]);
      expect(site.edits).to.have.lengthOf(1);
      expect(site.edits[0]).to.deep.include({
        action: 'edit',
        title: 'ירושלים',
        text: 'עריכה מקומית',
        summary: 'תיקון קטן',
        baserevid: '5000',
        basetimestamp: '2026-11-01T10:00:00Z',
        nocreate: '1',
        assert: 'user',
        token: site.csrfToken
      });
      expect(site.edits[0]).to.not.have.property('createonly');
      // No change tag until the site defines one
      expect(site.edits[0]).to.not.have.property('tags');
      // As the user (OAuth), in a form
      const post = site.requests.find(request => request.method === 'POST' && request.path === '/w/api.php');
      expect(site.accessTokens.has(post.auth)).to.be.true;

      expect(entries()).to.not.have.property('ירושלים');
      expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.deep.equal({ localRev: 101, siteRev: 1000, siteTimestamp: site.pages['ירושלים'].timestamp });
      expect(syncState.readPages(tempDir)['ירושלים']).to.deep.equal({ rev: 1000, timestamp: site.pages['ירושלים'].timestamp });

      // Not pending any more
      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
      // Edited again: on the revision the upload made
      addRevision(1, { id: 106, timestamp: '20261208100000', comment: 'שוב', text: 'עריכה מקומית שלישית' });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ base: { rev: 1000, timestamp: site.pages['ירושלים'].timestamp }, status: 'pending' });
      expect((await outbox.upload(['ירושלים']))[0]).to.include({ result: 'uploaded', siteRev: 1001 });
      expect(site.edits[1]).to.include({ baserevid: '1000', text: 'עריכה מקומית שלישית' });
    });

    it('should create a page made here only where the site has none', async function() {
      expect(await outbox.upload(['טיוטה חדשה'])).to.deep.equal([{ title: 'טיוטה חדשה', result: 'uploaded', siteRev: 1000, nochange: false }]);
      expect(site.edits[0]).to.include({ title: 'טיוטה חדשה', createonly: '1', text: 'דף שנכתב כאן' });
      expect(site.edits[0]).to.not.have.property('baserevid');
      expect(site.edits[0]).to.not.have.property('nocreate');

      // Another page made here, whose title the site has meanwhile
      addRevision(2, { id: 201, timestamp: '20261208100000', text: 'שינוי' });
      wiki.pages.push({ id: 6, ns: 0, title: 'עוד_דף', latest: 600 });
      wiki.revisions.push({ id: 600, page: 6, parent: 0, timestamp: '20261208110000', local: true, text: 'עוד' });
      writeWiki();
      site.pages['עוד דף'] = { revid: 900, timestamp: '2026-12-01T00:00:00Z', text: 'באתר' };
      const [result] = await outbox.upload(['עוד דף']);
      expect(result).to.include({ result: 'conflict', reason: 'existsOnSite' });
      expect(site.edits).to.have.lengthOf(1);
      expect(entries()['עוד דף']).to.include({ status: 'conflict', conflict: 'existsOnSite' });
    });

    it('should not send an edit whose page changed on the site, nor one already in conflict', async function() {
      site.pages['ירושלים'] = { revid: 5004, timestamp: '2026-12-04T10:00:00Z', text: 'שינוי באתר' };
      const results = await outbox.upload(['ירושלים', 'בסיס לא ידוע']);
      expect(results).to.deep.equal([
        { title: 'ירושלים', result: 'conflict', reason: 'changedOnSite', message: outbox.CONFLICTS.changedOnSite },
        { title: 'בסיס לא ידוע', result: 'conflict', reason: 'baseUnknown', message: outbox.CONFLICTS.baseUnknown }
      ]);
      expect(site.edits).to.deep.equal([]);
      expect(site.requests.filter(request => request.method === 'POST' && request.path === '/w/api.php')).to.deep.equal([]);
      expect(entries()['ירושלים']).to.include({ status: 'conflict', conflict: 'changedOnSite' });

      // Deleted on the site
      delete site.pages[EXPERIMENTS];
      expect((await outbox.upload([EXPERIMENTS]))[0]).to.include({ result: 'conflict', reason: 'deletedOnSite' });
    });

    it('should take the site\'s own conflict check as a conflict', async function() {
      // Someone edits the page between the app's look at it and its edit
      site.changeBeforeEdit = 'ירושלים';
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'conflict', reason: 'changedOnSite' });
      expect(site.edits).to.deep.equal([]);
      expect(entries()['ירושלים']).to.include({ status: 'conflict' });
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(5000);
    });

    it('should take an edit that changes nothing on the site as uploaded', async function() {
      site.pages['ירושלים'].text = 'עריכה מקומית';
      expect(await outbox.upload(['ירושלים'])).to.deep.equal([{ title: 'ירושלים', result: 'uploaded', siteRev: 5000, nochange: true }]);
      expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 101, siteRev: 5000 });
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(5000);
    });

    it('should keep an edit the site refuses pending, and say why', async function() {
      site.protected = ['ירושלים'];
      const [result] = await outbox.upload(['ירושלים']);
      expect(result.result).to.equal('failed');
      expect(result.message).to.include('protected');
      expect(entries()['ירושלים']).to.include({ status: 'pending' });
      expect(entries()['ירושלים'].lastError.message).to.include('protected');

      // A change tag the site does not define
      site.protected = [];
      outbox.configure({ editTag: 'hamichlol-offline' });
      const [tagged] = await outbox.upload(['ירושלים']);
      expect(tagged.result).to.equal('failed');
      expect(tagged.message).to.include('hamichlol-offline');
      site.definedTags = ['hamichlol-offline'];
      expect((await outbox.upload(['ירושלים']))[0].result).to.equal('uploaded');
      expect(site.edits[0].tags).to.equal('hamichlol-offline');
    });

    it('should ask for a new edit token once when the site no longer takes it', async function() {
      site.badTokenOnce = true;
      expect((await outbox.upload(['ירושלים']))[0].result).to.equal('uploaded');
      expect(site.requests.filter(request => request.params.meta === 'tokens')).to.have.lengthOf(2);
    });

    it('should stop the batch when the site cannot be reached, and keep the edits pending', async function() {
      site.unreachableOnEdit = true;
      const results = await outbox.upload(['ירושלים', 'טיוטה חדשה']);
      expect(results.map(result => result.result)).to.deep.equal(['failed', 'notTried']);
      expect(results[0].message).to.include('אין גישה לאתר');
      expect(entries()['ירושלים']).to.include({ status: 'pending' });
      expect(entries()['טיוטה חדשה']).to.include({ status: 'pending' });
      expect(site.requests.filter(request => request.params.title === 'טיוטה חדשה')).to.deep.equal([]);
      expect(account.getStatus().loggedIn).to.be.true;
    });

    it('should stop the batch when the site refuses the account', async function() {
      site.revoked = true;
      const results = await outbox.upload(['ירושלים', 'טיוטה חדשה']);
      expect(results.map(result => result.result)).to.deep.equal(['failed', 'notTried']);
      expect(results[0].message).to.include('האתר לא קיבל את ההתחברות');
      expect(account.getStatus().loggedIn).to.be.false;
      expect(entries()['ירושלים']).to.include({ status: 'pending' });
    });

    it('should upload only to the experiments page of the real site, without asking it anything about other pages', async function() {
      const { uploadAllowed } = outbox._internal;
      expect(uploadAllowed('ירושלים')).to.be.true;
      // The real site, whatever address it is reached at
      for (const url of [null, 'https://www.hamichlol.org.il', 'https://hamichlol.org.il/']) {
        setEnv({ HAMICHLOL_SITE_URL: url });
        expect(uploadAllowed('ירושלים'), String(url)).to.be.false;
        expect(uploadAllowed(EXPERIMENTS), String(url)).to.be.true;
      }
      expect(outbox.UPLOAD_ALLOWED_TITLES).to.deep.equal([EXPERIMENTS]);

      // Still logged in (to the fake site, in memory), now pointed at the
      // real one: no request may leave
      delete process.env.HAMICHLOL_SITE_URL;
      const asked = [];
      remote.setFetch(async url => {
        asked.push(String(url));
        throw new Error('no network in tests');
      });
      const results = await outbox.upload(['ירושלים', 'טיוטה חדשה']);
      expect(results.map(result => result.result)).to.deep.equal(['refused', 'refused']);
      expect(results[0].message).to.include(EXPERIMENTS);
      expect(asked).to.deep.equal([]);
      expect(entries()['ירושלים']).to.include({ status: 'pending' });
    });

    it('should refuse to upload while it cannot', async function() {
      const refused = async () => (await outbox.upload(['ירושלים']).catch(e => e)).message;

      account.logout();
      expect(await refused()).to.include('יש להתחבר');
      await login();

      require('../src/wiki-settings').writeSchemaFailure(serverManager.getPaths().mediaWikiPath, 'broken');
      expect(await refused()).to.include('הסנכרון');
      require('../src/wiki-settings').clearSchemaFailure(serverManager.getPaths().mediaWikiPath);

      await serverManager.stopServers();
      expect(await refused()).to.include('יש להפעיל את השרתים');

      process.env.DEV_MODE = 'true';
      expect(await refused()).to.include('במצב פיתוח');
      process.env.DEV_MODE = 'false';
      expect(site.edits).to.deep.equal([]);
    });

    it('should scan and upload one at a time', async function() {
      const seen = [];
      const listener = () => seen.push(outbox.getStatus().busy);
      outbox.events.on('change', listener);
      try {
        const runs = [outbox.scan(), outbox.upload(['ירושלים']), outbox.scan(), outbox.upload([EXPERIMENTS])];
        await Promise.all(runs);
      } finally {
        outbox.events.removeListener('change', listener);
      }
      // Each starts after the one before it ended
      expect(seen).to.deep.equal(['scan', null, 'upload', null, 'scan', null, 'upload', null]);
      expect(site.edits.map(edit => edit.title)).to.deep.equal(['ירושלים', EXPERIMENTS]);
    });
  });
});
