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
  // Replace what sync-pages.json records for `title` (recordPages keeps the newest)
  const setRecord = (title, record) => fs.writeFileSync(path.join(tempDir, syncState.PAGES_FILE), JSON.stringify({ ...syncState.readPages(tempDir), [title]: record }));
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

    it('should drop a page made here, still pending, whose page was deleted here', async function() {
      await outbox.scan();
      wiki.pages = wiki.pages.filter(entry => entry.id !== 2);
      writeWiki();
      await outbox.scan();
      expect(entries()).to.not.have.property('טיוטה חדשה');
      expect(entries()).to.have.property('ירושלים');
    });

    it('should keep an edit on a base when its page is deleted here, and take it back when the page is undeleted', async function() {
      await outbox.scan();
      const deleted = page(1);
      const conflicted = page(5);
      wiki.pages = wiki.pages.filter(entry => entry.id !== 1 && entry.id !== 5);
      writeWiki();

      await outbox.scan();

      // Kept, not uploadable: the base cannot be found again
      expect(entries()['ירושלים']).to.deep.include({ pageState: 'pageGone', status: 'pending', base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' } });
      // A conflict is kept too
      expect(entries()['בסיס לא ידוע']).to.deep.include({ pageState: 'pageGone', conflict: 'baseUnknown' });
      expect(outbox.getStatus()).to.include({ pending: 2, conflicts: 2 });

      // Undeleted: the same page id and revisions
      wiki.pages.push(deleted, conflicted);
      writeWiki();
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ pageState: null, status: 'pending', localRev: 101, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' } });
      expect(entries()['בסיס לא ידוע']).to.deep.include({ pageState: null, status: 'conflict', conflict: 'baseUnknown' });
    });

    it('should keep an edit when its page is moved away here, and take it back when the page is moved back', async function() {
      await outbox.scan();
      // Moved: the page (and a null revision, made here) under another
      // title, and a redirect, a new page made here, left under the old one
      page(1).title = 'ירושלים_העתיקה';
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'הועבר', text: 'עריכה מקומית' });
      wiki.pages.push({ id: 9, ns: 0, title: 'ירושלים', latest: 900 });
      wiki.revisions.push({ id: 900, page: 9, parent: 0, timestamp: '20261206100000', local: true, text: '#הפניה [[ירושלים העתיקה]]' });
      writeWiki();

      await outbox.scan();

      expect(entries()['ירושלים']).to.deep.include({ pageId: 1, pageState: 'pageReplaced', localRev: 101, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' } });
      expect(outbox.getStatus().entries.find(entry => entry.title === 'ירושלים').conflictMessage).to.equal(outbox.CONFLICTS.pageReplaced);
      // Under its new title, the site knows nothing of it
      expect(entries()['ירושלים העתיקה']).to.deep.include({ pageId: 1, conflict: 'baseUnknown' });

      // Moved back over the redirect (deleted), with another null revision
      wiki.pages = wiki.pages.filter(entry => entry.id !== 9);
      page(1).title = 'ירושלים';
      addRevision(1, { id: 103, timestamp: '20261206110000', comment: 'הוחזר', text: 'עריכה מקומית' });
      await outbox.scan();

      expect(entries()['ירושלים']).to.deep.include({ pageId: 1, pageState: null, status: 'pending', localRev: 103, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' } });
      // The conflict under the other title is kept, its page gone from there
      expect(entries()['ירושלים העתיקה']).to.deep.include({ pageState: 'pageGone' });
    });

    it('should not take another page with the title for the edit, even when it is edited here', async function() {
      await outbox.scan();
      // Deleted, and a page made here under the same title
      wiki.pages = wiki.pages.filter(entry => entry.id !== 1);
      wiki.pages.push({ id: 9, ns: 0, title: 'ירושלים', latest: 900 });
      wiki.revisions.push({ id: 900, page: 9, parent: 0, timestamp: '20261206100000', local: true, text: 'חדש' });
      writeWiki();
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ pageId: 1, pageState: 'pageReplaced', localRev: 101 });
      // The same page id back, but not its revisions
      wiki.pages = wiki.pages.filter(entry => entry.id !== 9);
      wiki.pages.push({ id: 1, ns: 0, title: 'ירושלים', latest: 950 });
      wiki.revisions.push({ id: 950, page: 1, parent: 0, timestamp: '20261206110000', local: true, text: 'אחר' });
      writeWiki();
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ pageState: 'pageReplaced', localRev: 101 });
    });

    it('should take a revision of the site recorded by time and SHA-1 as imported, whoever its author', async function() {
      // Imported, by an author that looks local (the site's 127.0.0.1)
      revision(400).local = true;
      revision(400).sha1 = 'sha-of-400';
      writeWiki();
      syncState.recordPages(tempDir, [{ title: 'לא נערך', revId: 8000, timestamp: '2026-11-03T10:00:00Z', sha1: 'sha-of-400' }]);
      await outbox.scan();
      expect(entries()).to.not.have.property('לא נערך');

      // And as the base: the revision under a local edit
      addRevision(4, { id: 401, timestamp: '20261206100000', text: 'שינוי' });
      await outbox.scan();
      expect(entries()['לא נערך']).to.deep.include({ base: { rev: 8000, timestamp: '2026-11-03T10:00:00Z' }, status: 'pending' });
    });

    it('should not take a revision of the time recorded but another SHA-1 for the base', async function() {
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5000, timestamp: '2026-11-01T10:00:00Z', sha1: 'another' }]);
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ base: null, baseUnknown: true, conflict: 'baseUnknown' });
      // Records without SHA-1 (from before it was kept): by time alone, as before
      expect(entries()[EXPERIMENTS]).to.deep.include({ base: { rev: 7000, timestamp: '2026-11-02T10:00:00Z' } });
    });

    it('should find the base of an edit whose base was never known once, when the record matches by time and SHA-1', async function() {
      await outbox.scan();
      expect(entries()['בסיס לא ידוע']).to.deep.include({ baseUnknown: true });
      // By time alone: not enough
      setRecord('בסיס לא ידוע', { rev: 9000, timestamp: '2026-11-04T10:00:00Z' });
      await outbox.scan();
      expect(entries()['בסיס לא ידוע']).to.deep.include({ base: null, baseUnknown: true });
      setRecord('בסיס לא ידוע', { rev: 9000, timestamp: '2026-11-04T10:00:00Z', sha1: 'sha1of500' });
      await outbox.scan();
      expect(entries()['בסיס לא ידוע']).to.deep.include({ base: { rev: 9000, timestamp: '2026-11-04T10:00:00Z' }, baseUnknown: false, status: 'pending', conflict: null });
      // Then fixed: another record is a conflict, not another base
      setRecord('בסיס לא ידוע', { rev: 9002, timestamp: '2026-11-05T10:00:00Z', sha1: 'x' });
      await outbox.scan();
      expect(entries()['בסיס לא ידוע']).to.deep.include({ base: { rev: 9000, timestamp: '2026-11-04T10:00:00Z' }, conflict: 'siteRevisionImported' });
    });

    it('should take a revision uploaded in the middle of a chain of local edits as the base of those after it', async function() {
      addRevision(1, { id: 102, timestamp: '20261206100000', text: 'ב' });
      addRevision(1, { id: 103, timestamp: '20261206110000', text: 'ג' });
      // 101 was uploaded as the site's 1500
      syncState.writeOutbox(tempDir, { entries: {}, anchors: { 'ירושלים': { localRev: 101, siteRev: 1500, siteTimestamp: '2026-12-05T12:00:00Z' } } });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 103, base: { rev: 1500, timestamp: '2026-12-05T12:00:00Z' }, status: 'pending' });
      // Only the local revisions after the anchor were read
      const chain = maintenanceLog().filter(entry => entry.script === 'sql' && entry.file.startsWith(outbox._internal.CHAIN_MARKER));
      expect(chain).to.have.lengthOf(1);
      expect(chain[0].file).to.include('r.rev_page = 1 AND r.rev_id >= 101');
      // The anchor brought the record up to it (as after an upload)
      expect(syncState.readPages(tempDir)['ירושלים']).to.deep.include({ rev: 1500 });
    });

    it('should not take an uploaded revision for a pending edit, nor ask for it again', async function() {
      syncState.writeOutbox(tempDir, { entries: {}, anchors: { 'ירושלים': { localRev: 101, siteRev: 1500, siteTimestamp: '2026-12-05T12:00:00Z' } } });
      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
      const query = maintenanceLog().filter(entry => entry.script === 'sql').pop();
      expect(query.file).to.include('r.rev_id NOT IN (101)');
    });

    it('should read only what it needs, with hundreds of local revisions', async function() {
      // 400 local edits of one page, and 300 pages uploaded
      let parent = 101;
      for (let id = 1000; id < 1400; id++) {
        wiki.revisions.push({ id, page: 1, parent, timestamp: `202612060${String(Math.floor((id - 1000) / 60)).padStart(1, '0')}${String((id - 1000) % 60).padStart(2, '0')}00`, local: true, comment: `עריכה ${id}`, text: 'x' });
        parent = id;
      }
      page(1).latest = 1399;
      const anchors = {};
      for (let id = 10; id < 310; id++) {
        wiki.pages.push({ id, ns: 0, title: `דף_${id}`, latest: id * 10000 });
        wiki.revisions.push({ id: id * 10000, page: id, parent: 0, timestamp: '20261201000000', local: true, text: 'הועלה' });
        anchors[`דף ${id}`] = { localRev: id * 10000, siteRev: 20000 + id, siteTimestamp: '2026-12-01T00:00:00Z' };
      }
      wiki.scanLog = path.join(tempDir, 'scan.log');
      writeWiki();
      const records = Object.fromEntries(Object.entries(anchors).map(([title, anchor]) => [title, { rev: anchor.siteRev, timestamp: anchor.siteTimestamp }]));
      fs.writeFileSync(path.join(tempDir, syncState.PAGES_FILE), JSON.stringify({ ...SAMPLE_RECORDS, ...records }));
      syncState.writeOutbox(tempDir, { entries: {}, anchors });

      await outbox.scan();

      // Walked back through all 400 to the base (an answer over 64 KiB, read whole)
      expect(entries()['ירושלים']).to.deep.include({ localRev: 1399, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' }, status: 'pending' });
      expect(Object.keys(entries()).filter(title => title.startsWith('דף '))).to.deep.equal([]);
      const sizes = readLines(wiki.scanLog).map(line => JSON.parse(line).rows);
      // The pages' current local revisions only, and not the uploaded ones
      expect(sizes[0]).to.equal(4);

      // Seen again: nothing walked back
      await outbox.scan();
      const queries = maintenanceLog().filter(entry => entry.script === 'sql');
      expect(queries.filter(entry => entry.file.startsWith(outbox._internal.CHAIN_MARKER))).to.have.lengthOf(1);
      // The pages' current local revisions, and those of the pages with edits
      expect(readLines(wiki.scanLog).map(line => JSON.parse(line).rows)[1]).to.equal(4 + 4);
    });

    it('should not hang on a loop in the revisions\' parents', function() {
      const { findBase } = outbox._internal;
      const top = { rev_id: '10', rev_parent_id: '11', parent_local: '1', parent_timestamp: '20261101000000', parent_sha1: 'a' };
      const chain = new Map([
        [11, { rev_id: '11', rev_parent_id: '10', parent_local: '1', parent_timestamp: '20261101000000', parent_sha1: 'a' }],
        [10, top]
      ]);
      expect(findBase(top, chain, null, { rev: 1, timestamp: '2026-01-01T00:00:00Z' })).to.deep.equal({ base: null, baseUnknown: true, baseLocalRev: null });
    });

    it('should bring the record of a page up to its last upload, should the app have stopped between the two', async function() {
      // The anchor kept, the record not yet
      syncState.writeOutbox(tempDir, { entries: {}, anchors: { 'ירושלים': { localRev: 101, siteRev: 1500, siteTimestamp: '2026-12-05T12:00:00Z' } } });
      await outbox.scan();
      expect(syncState.readPages(tempDir)['ירושלים']).to.deep.equal({ rev: 1500, timestamp: '2026-12-05T12:00:00Z' });
      addRevision(1, { id: 102, timestamp: '20261206100000', text: 'ב' });
      await outbox.scan();
      // No conflict: the record is the base
      expect(entries()['ירושלים']).to.deep.include({ base: { rev: 1500, timestamp: '2026-12-05T12:00:00Z' }, status: 'pending', conflict: null });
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

  describe('giving up on them, and showing them', function() {
    it('should give up on an edit as the user asked, and not bring it back while it is its page\'s current revision', async function() {
      await outbox.scan();
      await outbox.discard('ירושלים');
      expect(entries()).to.not.have.property('ירושלים');
      // By its page, not its title
      expect(syncState.readOutbox(tempDir).dismissed).to.deep.equal({ 1: [101] });

      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
      // Not asked for again
      const query = maintenanceLog().filter(entry => entry.script === 'sql').pop();
      expect(query.file).to.match(/r\.rev_id NOT IN \([^)]*\b101\b/);
      expect(outbox.getStatus().entries.map(entry => entry.title)).to.not.include('ירושלים');

      // Nothing to give up on
      expect((await outbox.discard('ירושלים').catch(e => e)).message).to.include('אין בדף הזה עריכה');
      expect((await outbox.discard(['ירושלים']).catch(e => e)).message).to.include('אין בדף הזה עריכה');
    });

    it('should take a later local edit of the page as a new edit, on the base under both, and say it takes the given-up changes along', async function() {
      await outbox.scan();
      await outbox.discard('ירושלים');
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'אחרי הוויתור', text: 'עוד' });

      await outbox.scan();

      expect(entries()['ירושלים']).to.deep.include({
        localRev: 102,
        base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        baseLocalRev: 100,
        status: 'pending',
        includesDiscarded: true
      });
      // Still kept out: the page's current revision is still one made here
      expect(syncState.readOutbox(tempDir).dismissed).to.deep.equal({ 1: [101] });
    });

    it('should not bring a given-up edit back when another page given up on under its title goes, and its own page comes back', async function() {
      await outbox.scan();
      // Page 1 deleted here; a new page made here takes its title
      const first = page(1);
      wiki.pages = wiki.pages.filter(entry => entry.id !== 1);
      wiki.pages.push({ id: 9, ns: 0, title: 'ירושלים', latest: 900 });
      wiki.revisions.push({ id: 900, page: 9, parent: 0, timestamp: '20261206100000', local: true, comment: 'דף אחר', text: 'אחר' });
      writeWiki();
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 101, pageState: 'pageReplaced' });
      await outbox.discard('ירושלים');
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 900, pageId: 9, base: null, includesDiscarded: false });
      await outbox.discard('ירושלים');
      expect(syncState.readOutbox(tempDir).dismissed).to.deep.equal({ 1: [101], 9: [900] });

      // Page 9 deleted, page 1 undeleted: its edit was given up on
      wiki.pages = wiki.pages.filter(entry => entry.id !== 9);
      wiki.pages.push(first);
      writeWiki();
      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
    });

    it('should say a later edit takes the given-up changes along when the page was moved away and back meanwhile', async function() {
      await outbox.scan();
      await outbox.discard('ירושלים');
      // Moved away: a null revision made here, and a redirect made here left under the title
      page(1).title = 'ירושלים_העתיקה';
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'העברה', text: 'עריכה מקומית' });
      wiki.pages.push({ id: 10, ns: 0, title: 'ירושלים', latest: 1000 });
      wiki.revisions.push({ id: 1000, page: 10, parent: 0, timestamp: '20261206100000', local: true, text: '#הפניה [[ירושלים העתיקה]]' });
      writeWiki();
      await outbox.scan();
      expect(entries()['ירושלים העתיקה']).to.deep.include({ localRev: 102, includesDiscarded: true });
      expect(entries()['ירושלים']).to.deep.include({ localRev: 1000, includesDiscarded: false });
      // And back, over the redirect
      wiki.pages = wiki.pages.filter(entry => entry.id !== 10);
      page(1).title = 'ירושלים';
      addRevision(1, { id: 103, timestamp: '20261206110000', comment: 'העברה חזרה', text: 'עריכה מקומית' });
      await outbox.scan();
      // The redirect's entry (a conflict: the site has a page by that title)
      // holds the title until it is given up on too
      expect(entries()['ירושלים']).to.deep.include({ pageId: 10, pageState: 'pageReplaced' });
      await outbox.discard('ירושלים');
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({
        pageId: 1,
        localRev: 103,
        base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        includesDiscarded: true
      });
    });

    it('should give up on the edit the list showed, and take a newer one made since as a new edit that takes it along', async function() {
      await outbox.scan();
      // Edited again, not scanned yet: the list still shows 101
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'שוב', text: 'עוד' });
      await outbox.discard('ירושלים');
      expect(syncState.readOutbox(tempDir).dismissed).to.deep.equal({ 1: [101] });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 102, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' }, status: 'pending', includesDiscarded: true });
    });

    it('should forget an edit given up on once an imported revision is its page\'s current one, and take an edit on it as on that base', async function() {
      await outbox.scan();
      // A newer revision of the site imported over the edit
      addRevision(1, { id: 105, timestamp: '20261206090000', local: false, text: 'מהאתר, חדש' });
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5005, timestamp: '2026-12-06T09:00:00Z', sha1: 'sha1of105' }]);
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ status: 'conflict' });
      await outbox.discard('ירושלים');
      await outbox.scan();
      expect(syncState.readOutbox(tempDir).dismissed).to.deep.equal({});
      addRevision(1, { id: 106, timestamp: '20261207100000', comment: 'על החדש', text: 'עוד' });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({
        localRev: 106,
        base: { rev: 5005, timestamp: '2026-12-06T09:00:00Z' },
        baseLocalRev: 105,
        status: 'pending',
        includesDiscarded: false
      });
    });

    it('should read the first shape of the edits given up on (by title) by their pages', function() {
      fs.writeFileSync(path.join(tempDir, syncState.OUTBOX_FILE), JSON.stringify({
        entries: {}, anchors: {}, dismissed: { 'ירושלים': { localRev: 101, pageId: 1 }, 'אחר': { localRev: 'x', pageId: 2 } }
      }));
      expect(syncState.readOutbox(tempDir).dismissed).to.deep.equal({ 1: [101] });
    });

    it('should leave the base of a later edit unknown, never wrong, when an import changed the record after the edit was given up on', async function() {
      await outbox.scan();
      await outbox.discard('ירושלים');
      // An older revision of the site imported under the given-up edit
      wiki.revisions.push({ id: 103, page: 1, parent: 100, timestamp: '20261203100000', local: false, text: 'מהאתר, מאוחר יותר' });
      writeWiki();
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5001, timestamp: '2026-12-03T10:00:00Z', sha1: 'sha1of103' }]);
      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
      addRevision(1, { id: 104, timestamp: '20261206100000', text: 'עוד' });

      await outbox.scan();

      // Made on 101, on 100: not the revision recorded now
      expect(entries()['ירושלים']).to.deep.include({ base: null, baseUnknown: true, status: 'conflict', conflict: 'baseUnknown' });
    });

    it('should not bring a given-up edit back when its page is deleted and undeleted', async function() {
      await outbox.scan();
      await outbox.discard('ירושלים');
      const deleted = page(1);
      wiki.pages = wiki.pages.filter(entry => entry.id !== 1);
      writeWiki();
      await outbox.scan();
      wiki.pages.push(deleted);
      writeWiki();
      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
    });

    it('should show an edit against its base in the local wiki\'s own diff, and a new page as all new', async function() {
      await outbox.scan();
      const shown = await outbox.describeEdit('ירושלים');
      expect(shown).to.include({ kind: 'diff', baseLocalRev: 100 });
      expect(shown.html).to.include('diff-addedline').and.to.include('עריכה מקומית').and.to.include('diff-deletedline');
      expect(await outbox.describeEdit('טיוטה חדשה')).to.deep.equal({ kind: 'new', text: 'דף שנכתב כאן' });
      // Base unknown: against the revision under it, still
      expect(await outbox.describeEdit('בסיס לא ידוע')).to.include({ kind: 'diff', baseLocalRev: 500 });
      expect(await outbox.localText('ירושלים')).to.equal('עריכה מקומית');
      expect((await outbox.describeEdit('לא נערך').catch(e => e)).message).to.include('אין בדף הזה עריכה');
    });

    it('should find the local revision of the base of an edit recorded without it, without moving the base', async function() {
      await outbox.scan();
      const file = syncState.readOutbox(tempDir);
      delete file.entries['ירושלים'].baseLocalRev;
      // A conflict the site found: the fill leaves it, and the base, as they are
      Object.assign(file.entries['ירושלים'], { status: 'conflict', conflict: 'changedOnSite' });
      file.entries[EXPERIMENTS].base = { rev: 6999, timestamp: '2026-10-01T00:00:00Z' };
      delete file.entries[EXPERIMENTS].baseLocalRev;
      syncState.writeOutbox(tempDir, file);
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({
        baseLocalRev: 100,
        base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' },
        baseUnknown: false,
        status: 'conflict',
        conflict: 'changedOnSite'
      });
      // Not the base fixed for it: nothing to show it against
      expect(entries()[EXPERIMENTS]).to.deep.include({ baseLocalRev: null, base: { rev: 6999, timestamp: '2026-10-01T00:00:00Z' } });
      expect(await outbox.describeEdit(EXPERIMENTS)).to.include({ kind: 'none' });
    });

    it('should tell the screen which edits may be uploaded, and which only on this computer\'s site', async function() {
      await outbox.scan();
      let status = outbox.getStatus();
      expect(status.restricted).to.be.false;
      expect(status.entries.find(entry => entry.title === 'ירושלים')).to.include({ uploadable: true, allowed: true });
      expect(status.entries.find(entry => entry.title === 'בסיס לא ידוע')).to.include({ uploadable: false, allowed: true });
      setEnv({ HAMICHLOL_SITE_URL: 'https://www.hamichlol.org.il' });
      status = outbox.getStatus();
      expect(status.restricted).to.be.true;
      expect(status.entries.find(entry => entry.title === 'ירושלים')).to.include({ allowed: false });
      expect(status.entries.find(entry => entry.title === EXPERIMENTS)).to.include({ allowed: true });
      expect(outbox.uploadAllowed('ירושלים')).to.be.false;
    });

    // The review of 8e1103a: kept with the edit (by its page), until it is
    // no longer waiting
    it('should keep the strongest kind of a resolution with its edit, across later edits, a move and a discard, until the edit goes', async function() {
      await outbox.scan();
      const kindOf = title => outbox.getStatus().entries.find(entry => entry.title === title).resolvedKind;
      const kept = () => syncState.readOutbox(tempDir).resolved;
      expect(kindOf('ירושלים')).to.equal(null);
      await outbox.recordResolution('ירושלים', 'columns');
      expect(kept()).to.deep.equal({ 1: { kind: 'columns' } });
      expect(kindOf('ירושלים')).to.equal('columns');
      // A merge, or a weaker kind, takes nothing away; a stronger one wins
      await outbox.recordResolution('ירושלים', 'merge');
      expect(kindOf('ירושלים')).to.equal('columns');
      await outbox.recordResolution('ירושלים', 'replace');
      await outbox.recordResolution('ירושלים', 'columns');
      expect(kept()).to.deep.equal({ 1: { kind: 'replace' } });
      // No edit of that title: nothing kept
      await outbox.recordResolution('לא נערך', 'replace');
      expect(kept()).to.deep.equal({ 1: { kind: 'replace' } });

      // Edited again: the same edit, on the same base
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'עוד תיקון', text: 'עריכה מקומית שנייה' });
      await outbox.scan();
      expect(entries()['ירושלים']).to.include({ localRev: 102 });
      expect(kindOf('ירושלים')).to.equal('replace');
      // Given up on: kept while the given-up revisions are (a later edit
      // takes them along) ...
      await outbox.discard('ירושלים');
      await outbox.scan();
      expect(kept()).to.deep.equal({ 1: { kind: 'replace' } });
      addRevision(1, { id: 105, timestamp: '20261207100000', comment: 'אחרי הוויתור', text: 'עוד' });
      await outbox.scan();
      expect(entries()['ירושלים']).to.include({ localRev: 105, includesDiscarded: true });
      expect(kindOf('ירושלים')).to.equal('replace');
      // ... and forgotten once the site's text is the page's current one
      // again, with no edit waiting
      await outbox.discard('ירושלים');
      addRevision(1, { id: 106, timestamp: '20261208090000', local: false, text: 'מהאתר, חדש' });
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5005, timestamp: '2026-12-08T09:00:00Z', sha1: 'sha1of106' }]);
      await outbox.scan();
      expect(kept()).to.deep.equal({});

      // Moved here: the edit under the new title, of the same page
      await outbox.recordResolution(EXPERIMENTS, 'columns');
      page(3).title = 'מוטי_בוט/ניסויים_אחרים';
      addRevision(3, { id: 302, timestamp: '20261206110000', comment: 'הועבר', text: 'ניסוי מקומי' });
      await outbox.scan();
      expect(kindOf('משתמש:מוטי בוט/ניסויים אחרים')).to.equal('columns');

      // A page made here and deleted: gone with its edit
      await outbox.recordResolution('טיוטה חדשה', 'unknown');
      wiki.pages = wiki.pages.filter(entry => entry.id !== 2);
      writeWiki();
      await outbox.scan();
      expect(kept()).to.deep.equal({ 3: { kind: 'columns' } });
    });

    it('should drop resolutions kept in the first shape (by title, at one revision)', function() {
      syncState.writeOutbox(tempDir, { entries: {}, anchors: {}, resolved: { 'ירושלים': { localRev: 101, kind: 'replace' }, 1948: { localRev: 7, kind: 'replace' }, 3: { kind: 'columns' } } });
      expect(syncState.readOutbox(tempDir).resolved).to.deep.equal({ 3: { kind: 'columns' } });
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
      // With the export's SHA-1 of the revision
      expect(syncState.readPages(tempDir)['ירושלים']).to.deep.equal({ rev: 5003, timestamp: '2026-12-03T10:00:00Z', sha1: 'abc' });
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
      // Resolved in a form that put the user's text over the site's: the
      // kind goes with the upload (the review of 8e1103a)
      await outbox.scan();
      await outbox.recordResolution('ירושלים', 'replace');
      const results = await outbox.upload(['ירושלים']);
      expect(syncState.readOutbox(tempDir).resolved).to.deep.equal({});

      expect(results).to.deep.equal([{ title: 'ירושלים', result: 'uploaded', siteRev: 1000, nochange: false }]);
      expect(site.edits).to.have.lengthOf(1);
      expect(site.edits[0]).to.deep.include({
        action: 'edit',
        title: 'ירושלים',
        text: 'עריכה מקומית',
        summary: 'תיקון קטן',
        baserevid: '5000',
        nocreate: '1',
        assert: 'user',
        token: site.csrfToken
      });
      // Sent at once: nothing asked of the site about the page before; what
      // it saved is checked after (one query)
      const asked = site.requests.filter(request => request.params.prop === 'revisions' || request.params.action === 'edit');
      expect(asked.map(request => request.params.action === 'edit' ? 'edit' : `revids=${request.params.revids}`)).to.deep.equal(['edit', 'revids=1000']);
      // Nor starttimestamp: the site's own (the time of the request) is enough
      expect(site.edits[0]).to.not.have.property('starttimestamp');
      // Not basetimestamp: with it, the site would let the edit overwrite a
      // change this account made since on the site (userWasLastToEdit)
      expect(site.edits[0]).to.not.have.property('basetimestamp');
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

    it('should send an edit whose page changed on the site, and take the site\'s answer that the changes overlap as a conflict; not send one already in conflict', async function() {
      site.history[5000] = 'מהאתר';
      site.pages['ירושלים'] = { revid: 5004, timestamp: '2026-12-04T10:00:00Z', text: 'שינוי באתר' };
      const results = await outbox.upload(['ירושלים', 'בסיס לא ידוע']);
      expect(results).to.deep.equal([
        { title: 'ירושלים', result: 'conflict', reason: 'changedOnSite', message: outbox.CONFLICTS.changedOnSite },
        { title: 'בסיס לא ידוע', result: 'conflict', reason: 'baseUnknown', message: outbox.CONFLICTS.baseUnknown }
      ]);
      expect(site.edits).to.deep.equal([]);
      const posts = site.requests.filter(request => request.method === 'POST' && request.path === '/w/api.php');
      expect(posts.map(request => [request.params.title, request.params.baserevid])).to.deep.equal([['ירושלים', '5000']]);
      expect(entries()['ירושלים']).to.include({ status: 'conflict', conflict: 'changedOnSite' });
      expect(site.pages['ירושלים'].text).to.equal('שינוי באתר');

      // Deleted on the site: nocreate, and the site's missingtitle
      delete site.pages[EXPERIMENTS];
      expect((await outbox.upload([EXPERIMENTS]))[0]).to.include({ result: 'conflict', reason: 'deletedOnSite' });
      expect(site.pages).to.not.have.property(EXPERIMENTS);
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
      // A site on this computer only (the tests' fake site)
      for (const url of [site.url, 'http://localhost:8080', 'http://[::1]:9000/w']) {
        setEnv({ HAMICHLOL_SITE_URL: url });
        expect(uploadAllowed('ירושלים'), url).to.be.true;
      }
      // Any other, whatever address it is reached at
      for (const url of [null, 'https://www.hamichlol.org.il', 'https://hamichlol.org.il/', 'https://www.hamichlol.org.il./',
        'https://104.26.0.1', 'https://example.org', 'http://127.0.0.1.example.org', 'not an address']) {
        setEnv({ HAMICHLOL_SITE_URL: url });
        expect(uploadAllowed('ירושלים'), String(url)).to.be.false;
        expect(uploadAllowed(EXPERIMENTS), String(url)).to.be.true;
      }
      expect(outbox.UPLOAD_ALLOWED_TITLES).to.deep.equal([EXPERIMENTS]);

      setEnv({ HAMICHLOL_SITE_URL: site.url });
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

    // Texts of five lines. The local edit changes the first line, someone on
    // the site (changeBeforeEdit) the last: with unchanged lines between
    // them, diff3 (and the fake site, which follows it) merges the two
    const LINES = ['שורה א', 'שורה ב', 'שורה ג', 'שורה ד', 'שורה ה'];
    const lines = (...changes) => LINES.map((line, i) => changes[i] || line).join('\n');
    const MERGED = lines('שורה א מקומית', null, null, null, 'שורה ה (someone else)');
    function fiveLines() {
      revision(100).text = lines();
      revision(101).text = lines('שורה א מקומית');
      revision(300).text = lines().replace(/שורה/g, 'ניסוי');
      revision(301).text = lines('ניסוי א מקומי').replace(/שורה/g, 'ניסוי');
      writeWiki();
      site.pages['ירושלים'].text = lines();
      site.pages[EXPERIMENTS].text = lines().replace(/שורה/g, 'ניסוי');
    }
    const refreshes = () => syncState.readOutbox(tempDir).refreshes;
    const exportRequests = () => site.requests.filter(request => request.params.export === '1');

    it('should take an edit the site merged with a change made there meanwhile as uploaded, and import the page again from the site', async function() {
      fiveLines();
      site.changeBeforeEdit = 'ירושלים';
      await outbox.scan();
      await outbox.recordResolution('ירושלים', 'columns');
      const told = [];
      const results = await outbox.upload(['ירושלים'], { onProgress: result => told.push({ ...result }) });
      expect(syncState.readOutbox(tempDir).resolved).to.deep.equal({});

      expect(results).to.deep.equal([{ title: 'ירושלים', result: 'uploaded', merged: true, siteRev: 1001, nochange: false, otherChange: true, refreshed: true, refreshStatus: 'done' }]);
      expect(site.edits).to.have.lengthOf(1);
      expect(site.pages['ירושלים']).to.include({ revid: 1001, text: MERGED });
      expect(told.map(result => [result.result, Boolean(result.refreshing), result.refreshed])).to.deep.equal([
        ['sending', false, undefined], ['uploaded', false, undefined], ['uploaded', true, undefined], ['uploaded', false, true]
      ]);
      // Checked after the save: the revision's parent is not the base
      const checked = site.requests.filter(request => request.params.prop === 'revisions');
      expect(checked.map(request => request.params.revids)).to.deep.equal(['1001']);
      // No anchor: the site's text is not the local one
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});
      expect(entries()).to.not.have.property('ירושלים');

      // Imported again: the site's export, asked as the user (a form)
      const [exported] = exportRequests();
      expect(exported).to.include({ method: 'POST' });
      expect(exported.params.titles).to.equal('ירושלים');
      expect(site.accessTokens.has(exported.auth)).to.be.true;
      const imports = maintenanceLog().filter(entry => entry.script === 'importDump');
      expect(imports).to.have.lengthOf(1);
      expect(imports[0].input).to.include('<id>1001</id>');
      expect(imports[0].input).to.include('שורה א מקומית');
      expect(fs.readdirSync(tempDir).filter(name => name.startsWith('sync-refresh-'))).to.deep.equal([]);
      // The site's revision is the page's here now, and is recorded
      wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      const top = revision(page(1).latest);
      expect(top).to.include({ local: false, text: MERGED });
      expect(syncState.readPages(tempDir)['ירושלים']).to.include({ rev: 1001, timestamp: site.pages['ירושלים'].timestamp });
      expect(refreshes()['ירושלים']).to.include({ status: 'done', localRev: 101, siteRev: 1001, importedLocalRev: top.id, otherChange: true });
      // What the site has, against what was sent: the local wiki's diff
      const shown = await outbox.describeRefresh('ירושלים');
      expect(shown.kind).to.equal('diff');
      expect(shown.html).to.include('someone else');
      // The merged upload is forgotten: the page's top is the site's now
      await outbox.scan();
      expect(syncState.readOutbox(tempDir).merged).to.deep.equal({});
      expect(entries()).to.not.have.property('ירושלים');
      // Taken off the screen's list when the user asks
      outbox.dismissRefresh('ירושלים');
      expect(refreshes()).to.deep.equal({});
    });

    it('should take changes to adjacent lines for a conflict, as diff3 does', async function() {
      fiveLines();
      revision(101).text = lines(null, null, null, 'שורה ד מקומית');
      writeWiki();
      site.changeBeforeEdit = 'ירושלים';
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'conflict', reason: 'changedOnSite' });
      expect(site.edits).to.deep.equal([]);
      expect(refreshes()).to.deep.equal({});
    });

    it('should keep a merged upload whose page could not be imported again, say why, and try again', async function() {
      fiveLines();
      site.changeBeforeEdit = 'ירושלים';
      site.exportFails = 1;
      const [result] = await outbox.upload(['ירושלים']);

      // Uploaded all the same
      expect(result).to.include({ result: 'uploaded', merged: true, siteRev: 1001, refreshed: false, refreshStatus: 'pending' });
      expect(result.refreshError).to.include('database query error');
      expect(maintenanceLog().filter(entry => entry.script === 'importDump')).to.deep.equal([]);
      expect(syncState.readOutbox(tempDir).merged).to.deep.equal({ 1: [101] });
      await outbox.scan();
      expect(entries()).to.not.have.property('ירושלים');
      // Kept, also for the app's next run: the screen lists it
      expect(outbox.getStatus().refreshes).to.have.lengthOf(1);
      expect(outbox.getStatus().refreshes[0]).to.include({ title: 'ירושלים', status: 'pending', siteRev: 1001 });
      expect(outbox.getStatus().refreshes[0].error).to.include('database query error');
      expect(() => outbox.dismissRefresh('ירושלים')).to.throw();

      // Tried again (as the screen opens): imported
      expect(await outbox.retryRefreshes()).to.deep.equal([{ title: 'ירושלים', status: 'done', error: null }]);
      expect(refreshes()['ירושלים']).to.include({ status: 'done' });
      // And not again
      expect(await outbox.retryRefreshes()).to.deep.equal([]);
      expect(exportRequests()).to.have.lengthOf(2);
    });

    it('should send a local edit made after a merged upload, and let the site merge it; a removal of what went up already is not kept', async function() {
      fiveLines();
      site.changeBeforeEdit = 'ירושלים';
      site.exportFails = 2;
      await outbox.upload(['ירושלים']);
      // Edited again here, before the page is imported: on the same base, with
      // a note that the site has the earlier edit already
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'שוב', text: lines('שורה א מקומית', null, 'שורה ג מקומית') });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 102, base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' }, status: 'pending', afterMerge: true });
      // Merged cleanly: the change made on the site stays, the first line is
      // the same on both sides. Not someone else's change: the app's own
      // upload is the revision between
      const [again] = await outbox.upload(['ירושלים']);
      expect(again).to.include({ result: 'uploaded', merged: true, otherChange: false, refreshed: false });
      const second = lines('שורה א מקומית', null, 'שורה ג מקומית', null, 'שורה ה (someone else)');
      expect(site.pages['ירושלים'].text).to.equal(second);

      // A partial revert of what went up already (the first line back as it
      // was), on the same base: to the site's merge, only the site changed the
      // first line, and it keeps it. Nothing new is saved
      addRevision(1, { id: 103, timestamp: '20261206110000', comment: 'ביטול', text: lines(null, null, 'שורה ג מקומית') });
      await outbox.scan();
      expect(entries()['ירושלים']).to.include({ localRev: 103, status: 'pending', afterMerge: true });
      const [revert] = await outbox.upload(['ירושלים']);
      expect(revert).to.include({ result: 'uploaded', merged: true, nochange: true, otherChange: false, refreshed: true });
      expect(site.pages['ירושלים'].text).to.equal(second);
      // Shown: what the site has against what was sent, the first line too
      const shown = await outbox.describeRefresh('ירושלים');
      expect(shown.kind).to.equal('diff');
      expect(shown.html).to.include('שורה א מקומית');
    });

    it('should take a local edit made after a merged upload, before the page was imported again, for a conflict once it is', async function() {
      fiveLines();
      site.changeBeforeEdit = 'ירושלים';
      site.exportFails = 1;
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ merged: true, refreshed: false });
      addRevision(1, { id: 102, timestamp: '20261208100000', comment: 'שוב', text: lines('שורה א מקומית', 'שורה ב מקומית') });
      await outbox.scan();
      expect(entries()['ירושלים']).to.include({ localRev: 102, status: 'pending', afterMerge: true });

      const [outcome] = await outbox.refreshPages(['ירושלים']);
      // The site's revision is older than the local edit: imported under it,
      // another revision of the site than the edit's base
      expect(outcome).to.deep.equal({ title: 'ירושלים', status: 'underLocal', error: outbox.REFRESH_STATUS.underLocal });
      wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      expect(page(1).latest).to.equal(102);
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(1001);
      expect(entries()['ירושלים']).to.include({ localRev: 102, status: 'conflict', conflict: 'siteRevisionImported' });
      expect(outbox.getStatus().entries.find(item => item.title === 'ירושלים').uploadable).to.be.false;
    });

    it('should say when the local edit stays current after the import, by its time (a clock ahead)', async function() {
      fiveLines();
      // Made "after" the site's merge, by the local clock
      revision(101).timestamp = '20301205100000';
      writeWiki();
      site.changeBeforeEdit = 'ירושלים';
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ merged: true, refreshed: false, refreshStatus: 'underLocal', refreshError: outbox.REFRESH_STATUS.underLocal });
      wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
      expect(page(1).latest).to.equal(101);
      expect(refreshes()['ירושלים']).to.include({ status: 'underLocal' });
    });

    it('should import the pages of all the merged uploads of a batch again at once, after it', async function() {
      fiveLines();
      site.changeBeforeEdit = 'ירושלים';
      site.onEdit = params => {
        if (params.title === EXPERIMENTS) {
          site.onEdit = null;
          site.changeDuringEdit = { title: EXPERIMENTS, text: lines(null, null, null, null, 'ניסוי ה באתר').replace(/שורה/g, 'ניסוי') };
        }
      };
      const results = await outbox.upload(['ירושלים', EXPERIMENTS]);
      expect(results.map(result => [result.title, result.result, result.merged, result.refreshed])).to.deep.equal([
        ['ירושלים', 'uploaded', true, true], [EXPERIMENTS, 'uploaded', true, true]
      ]);
      expect(exportRequests().map(request => request.params.titles)).to.deep.equal([`ירושלים|${EXPERIMENTS}`]);
      expect(maintenanceLog().filter(entry => entry.script === 'importDump')).to.have.lengthOf(1);
      expect(syncState.readPages(tempDir)[EXPERIMENTS].rev).to.equal(site.pages[EXPERIMENTS].revid);
    });

    it('should not anchor an edit the site merged when its answer names the base (oldrevid from before the save)', async function() {
      fiveLines();
      // Someone saves a change between the site's first look at the page and
      // the save: the answer's oldrevid is still the base
      site.changeDuringEdit = { title: 'ירושלים', text: lines(null, null, null, null, 'שורה ה (someone else)') };
      const [result] = await outbox.upload(['ירושלים']);
      const saved = site.pages['ירושלים'];
      expect(saved.text).to.equal(MERGED);
      expect(result).to.include({ result: 'uploaded', merged: true, siteRev: saved.revid, otherChange: true, refreshed: true });
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});

      // Someone saves the very text the merge comes to (the local change and
      // more): no new revision, and an answer that names the base and the
      // other's revision, without nochange
      fiveLines();
      site.pages['ירושלים'] = { revid: 5000, timestamp: '2026-11-01T10:00:00Z', text: lines() };
      addRevision(1, { id: 102, timestamp: '20261206100000', text: lines('שורה א מקומית') });
      setRecord('ירושלים', { rev: 5000, timestamp: '2026-11-01T10:00:00Z' });
      fs.writeFileSync(path.join(tempDir, syncState.OUTBOX_FILE), JSON.stringify({ entries: {}, anchors: {}, dismissed: {}, merged: {}, refreshes: {} }));
      await outbox.scan();
      expect(entries()['ירושלים']).to.include({ localRev: 102, status: 'pending' });
      site.changeDuringEdit = { title: 'ירושלים', text: MERGED };
      const edits = site.edits.length;
      const [same] = await outbox.upload(['ירושלים']);
      expect(site.edits).to.have.lengthOf(edits);
      expect(same).to.include({ result: 'uploaded', merged: true, siteRev: site.pages['ירושלים'].revid, nochange: false });
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});
    });

    it('should not anchor an edit the site saved as a new page, when it was to edit one (deleted during the edit)', async function() {
      site.deleteDuringEdit = 'ירושלים';
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'uploaded', merged: true });
      expect(result.warning).to.include('יצר את הדף מחדש');
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});
      // Imported again; the site has the text that was sent
      expect(result).to.include({ refreshed: true });
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(1000);
      const shown = await outbox.describeRefresh('ירושלים');
      expect(shown).to.include({ kind: 'diff' });
      expect(shown.html.trim()).to.equal('');
    });

    it('should keep an edit pending when what the site saved could not be checked, and settle it on the next try', async function() {
      remote.setFetch(async (url, options) => {
        if (String(url).includes('revids=')) {
          throw new Error('no network');
        }
        return fetch(url, options);
      });
      const results = await outbox.upload(['ירושלים', EXPERIMENTS]);
      expect(results.map(result => result.result)).to.deep.equal(['failed', 'notTried']);
      expect(results[0].message).to.include('העריכה נשמרה באתר (גרסה 1000)');
      expect(entries()['ירושלים']).to.include({ status: 'pending', sentUnconfirmed: true });
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});

      remote.setFetch((...args) => fetch(...args));
      const [again] = await outbox.upload(['ירושלים']);
      expect(again).to.deep.equal({ title: 'ירושלים', result: 'uploaded', siteRev: 1000, nochange: true });
      expect(site.edits).to.have.lengthOf(1);
      expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 101, siteRev: 1000 });
    });

    it('should take a null edit as uploaded only where the site\'s current text is the local one', async function() {
      // The page changed on the site after the edit, before the app asked
      // which revision has the text
      site.pages['ירושלים'].text = 'עריכה מקומית';
      remote.setFetch(async (url, options) => {
        if (String(url).includes('rvprop=ids%7Ctimestamp%7Csha1')) {
          site.pages['ירושלים'] = { revid: 5010, parentid: 5000, timestamp: '2026-12-07T11:00:00Z', text: 'עוד שינוי', user: 'someone' };
        }
        return fetch(url, options);
      });
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'uploaded', merged: true, siteRev: 5010, nochange: true, otherChange: false });
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(5010);
    });

    it('should say when the page of a null edit was deleted on the site since, and not try to import it', async function() {
      site.pages['ירושלים'].text = 'עריכה מקומית';
      remote.setFetch(async (url, options) => {
        if (String(url).includes('rvprop=ids%7Ctimestamp%7Csha1')) {
          delete site.pages['ירושלים'];
        }
        return fetch(url, options);
      });
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'uploaded', merged: true, siteRev: null, refreshed: false, refreshStatus: 'deleted', refreshError: outbox.REFRESH_STATUS.deleted });
      expect(refreshes()['ירושלים']).to.include({ status: 'deleted' });
      expect(exportRequests()).to.deep.equal([]);
      expect(await outbox.retryRefreshes()).to.deep.equal([]);
    });

    describe('importing pages again', function() {
      const packages = require('../src/sync/packages');
      const item = (title, minRev = null) => ({ title, minRev });

      it('should ask for at most 50 titles at a time, and import only the pages the export holds', async function() {
        const titles = Array.from({ length: 51 }, (_, i) => `דף שאין ${i}`);
        site.pages['דף שאין 7'] = { revid: 8100, timestamp: '2026-12-07T10:00:00Z', text: 'יש' };
        const results = await packages.refreshFromSite(titles.map(title => item(title)));
        expect(exportRequests().map(request => request.params.titles.split('|').length)).to.deep.equal([50, 1]);
        expect(results.filter(result => result.refreshed).map(result => result.title)).to.deep.equal(['דף שאין 7']);
        expect(results.filter(result => result.missing)).to.have.lengthOf(50);
        const imports = maintenanceLog().filter(entry => entry.script === 'importDump');
        expect(imports).to.have.lengthOf(1);
        expect(imports[0].input.match(/<page>/g)).to.have.lengthOf(1);
      });

      it('should import only the titles the export holds at the revision asked for, or newer', async function() {
        site.pages[EXPERIMENTS] = { revid: 7001, parentid: 7000, timestamp: '2026-12-07T10:00:00Z', text: 'חדש' };
        site.historyInfo[7000] = { revid: 7000, parentid: 0, timestamp: '2026-11-02T10:00:00Z', title: EXPERIMENTS, text: 'ניסוי באתר' };
        site.pages['לא נערך'] = { revid: 8001, timestamp: '2026-12-07T10:00:00Z', text: 'באתר' };
        site.exportStale = [EXPERIMENTS];
        site.exportOmit = ['לא נערך'];
        const results = await packages.refreshFromSite([item('ירושלים', 5000), item(EXPERIMENTS, 7001), item('לא נערך', 8001)]);
        expect(results.map(result => [result.title, result.refreshed, Boolean(result.missing)])).to.deep.equal([
          ['ירושלים', true, false], [EXPERIMENTS, false, false], ['לא נערך', false, true]
        ]);
        expect(results[1].error).to.include('גרסה ישנה');
        const [imported] = maintenanceLog().filter(entry => entry.script === 'importDump');
        expect(imported.input).to.include('<title>ירושלים</title>').and.to.not.include('חדש').and.to.not.include('ניסוי באתר');
      });

      it('should not import an export of another site, nor keep the file of an import that failed', async function() {
        site.exportBase = 'https://evil.example/wiki/Main';
        let [result] = await packages.refreshFromSite([item('ירושלים')]);
        expect(result.refreshed).to.be.false;
        expect(result.error).to.match(/המכלול|evil/);
        site.exportBase = null;

        restoreEnv = (previous => {
          const restore = setEnv({ FAKE_PHP_FAIL_SCRIPT: 'importDump' });
          return () => {
            restore();
            previous();
          };
        })(restoreEnv);
        [result] = await packages.refreshFromSite([item('ירושלים')]);
        expect(result.refreshed).to.be.false;
        expect(fs.readdirSync(tempDir).filter(name => name.startsWith(packages.REFRESH_FILE_PREFIX))).to.deep.equal([]);

        // Left by an app that stopped half-way: removed at the next start
        fs.writeFileSync(path.join(tempDir, `${packages.REFRESH_FILE_PREFIX}abc.xml`), '<mediawiki/>');
        packages.removeLeftoverFiles(tempDir);
        expect(fs.readdirSync(tempDir).filter(name => name.startsWith(packages.REFRESH_FILE_PREFIX))).to.deep.equal([]);
      });

      it('should wait for an import the user started, and say so', async function() {
        const file = path.join(tempDir, 'export.xml');
        fs.writeFileSync(file, site.exportXml ? site.exportXml(['לא נערך']) : (await account.apiPost({ action: 'query', titles: 'ירושלים', export: '1' })).query.export);
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const originalStop = background.stop;
        let stops = 0;
        background.stop = async () => {
          stops += 1;
          if (stops === 1) {
            await gate;
          }
          return originalStop();
        };
        try {
          const userImport = importExportFile(file);
          const notes = [];
          const refresh = packages.refreshFromSite([item('ירושלים')], { onProgress: note => notes.push(note) });
          for (let i = 0; i < 100 && notes.length === 0; i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          expect(notes).to.deep.equal(['ממתין לסיום ייבוא אחר...']);
          release();
          await userImport;
          const [result] = await refresh;
          expect(result.refreshed).to.be.true;
        } finally {
          background.stop = originalStop;
        }
      });
    });

    it('should not let the edit overwrite a change this account made on the site since', async function() {
      // As from another device: the site would suppress the conflict with
      // basetimestamp (the fake does so too, as MediaWiki does)
      const probe = await account.apiPost({ action: 'edit', title: EXPERIMENTS, text: 'בדיקה', baserevid: '6999', basetimestamp: '2026-11-01T00:00:00Z', token: (await account.apiGet({ action: 'query', meta: 'tokens', type: 'csrf' })).query.tokens.csrftoken })
        .catch(e => e);
      expect(probe).to.be.instanceOf(remote.ApiError);
      site.pages[EXPERIMENTS].user = site.username;
      const suppressed = await account.apiPost({ action: 'edit', title: EXPERIMENTS, text: 'בדיקה', baserevid: '6999', basetimestamp: '2026-11-01T00:00:00Z', token: site.csrfToken });
      expect(suppressed.edit.result).to.equal('Success');
      site.edits = [];
      site.pages[EXPERIMENTS] = { revid: 7000, timestamp: '2026-11-02T10:00:00Z', text: 'ניסוי באתר', user: 'someone' };

      site.changeBeforeEdit = { title: 'ירושלים', self: true };
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'conflict', reason: 'changedOnSite' });
      expect(site.pages['ירושלים'].text).to.equal('מהאתר (someone else)');
    });

    it('should not take an edit for uploaded without the site\'s new revision', async function() {
      site.editAnswer = { result: 'Failure', captcha: { type: 'image' } };
      const [failure] = await outbox.upload(['ירושלים']);
      expect(failure.result).to.equal('failed');
      expect(failure.message).to.include('לבדוק את הדף באתר');
      expect(entries()['ירושלים']).to.include({ status: 'pending' });
      expect(entries()['ירושלים'].lastError.message).to.include('Failure');

      // Saved, it says, but without the revision
      site.pages['ירושלים'] = { revid: 5000, timestamp: '2026-11-01T10:00:00Z', text: 'מהאתר' };
      site.editAnswer = { result: 'Success', title: 'ירושלים', newrevid: '1001' };
      const [malformed] = await outbox.upload(['ירושלים']);
      expect(malformed.result).to.equal('failed');
      expect(malformed.message).to.include('לבדוק את הדף באתר');
      expect(syncState.readOutbox(tempDir).anchors).to.deep.equal({});
      expect(entries()['ירושלים'].lastError.message).to.include('לא מסר את הגרסה החדשה');
    });

    it('should stop the batch on the errors every edit would get', async function() {
      const stops = [
        { code: 'assertuserfailed', text: 'You are no longer logged in.' },
        { code: 'readonly', text: 'The wiki is currently in read-only mode.' },
        { code: 'ratelimited', text: "You've exceeded your rate limit." },
        { code: 'blocked', text: 'You have been blocked from editing.' },
        { code: 'autoblocked', text: 'Your IP address has been blocked automatically.' },
        { code: 'internal_api_error_DBQueryError', text: 'A database query error has occurred.' },
        { code: 'internal_api_error_Exception', text: 'Internal error.', status: 500 }
      ];
      for (const error of stops) {
        site.editError = error;
        const results = await outbox.upload(['ירושלים', EXPERIMENTS]);
        expect(results.map(entry => entry.result), error.code).to.deep.equal(['failed', 'notTried']);
        expect(results[0].message, error.code).to.include(error.text);
        expect(entries()['ירושלים'], error.code).to.include({ status: 'pending' });
      }
      expect(account.getStatus().loggedIn).to.be.true;

      // A server error without the API's error
      remote.setFetch(async (url, options) => {
        if (options && options.method === 'POST' && String(url).endsWith('/w/api.php')) {
          return new Response('{}', { status: 502, headers: { 'Content-Type': 'application/json' } });
        }
        return fetch(url, options);
      });
      const results = await outbox.upload(['ירושלים', EXPERIMENTS]);
      expect(results.map(entry => entry.result)).to.deep.equal(['failed', 'notTried']);
      expect(results[0].message).to.include('502');
      expect(site.edits).to.deep.equal([]);
    });

    it('should keep an edit an edit filter stopped pending, with the filter\'s words, and go on to the next', async function() {
      for (const code of ['abusefilter-warning', 'abusefilter-disallowed']) {
        site.editError = { code, text: `מסנן 12: ${code}` };
        const results = await outbox.upload(['ירושלים', EXPERIMENTS]);
        expect(results[0]).to.include({ result: 'failed' });
        expect(results[0].message).to.include(`מסנן 12: ${code}`);
        expect(entries()['ירושלים']).to.include({ status: 'pending' });
        expect(entries()['ירושלים'].lastError.message).to.include(`מסנן 12: ${code}`);
        // Not sent again by itself
        expect(site.edits.filter(edit => edit.title === 'ירושלים')).to.deep.equal([]);
        if (code === 'abusefilter-warning') {
          expect(results[1]).to.include({ result: 'uploaded' });
        }
      }
    });

    it('should not make a second revision when the answer of the first was cut off after the site saved it', async function() {
      site.cutAfterSave = true;
      const [first] = await outbox.upload(['ירושלים']);
      expect(first.result).to.equal('failed');
      expect(site.edits).to.have.lengthOf(1);
      expect(entries()['ירושלים']).to.include({ status: 'pending' });

      // Sent again on the old base: the site has the edit's text already. In
      // MediaWiki (read in its source, not tried on the site) merge3 gives the
      // current text when it is the edit's, and the edit is a null edit
      // (nochange), as the fake has it. The app asks which revision has the
      // text, and keeps that revision as the upload's.
      const [second] = await outbox.upload(['ירושלים']);
      expect(second).to.deep.equal({ title: 'ירושלים', result: 'uploaded', siteRev: 1000, nochange: true });
      expect(site.edits).to.have.lengthOf(1);
      expect(site.pages['ירושלים'].revid).to.equal(1000);
      expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 101, siteRev: 1000 });
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(1000);
    });

    it('should upload the text it read, and keep a local edit made meanwhile pending on it', async function() {
      // Edited here while the edit is on its way
      site.onEdit = () => {
        site.onEdit = null;
        addRevision(1, { id: 102, timestamp: '20261207100000', comment: 'בינתיים', text: 'עריכה בינתיים' });
      };
      const [result] = await outbox.upload(['ירושלים']);
      expect(result).to.include({ result: 'uploaded', siteRev: 1000 });
      expect(site.edits[0]).to.include({ text: 'עריכה מקומית' });
      expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 101, siteRev: 1000 });

      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ localRev: 102, base: { rev: 1000, timestamp: site.pages['ירושלים'].timestamp }, status: 'pending', conflict: null });
    });

    it('should not send an edit when the site refuses an edit token twice', async function() {
      site.badTokenTimes = 2;
      const [result] = await outbox.upload(['ירושלים']);
      expect(result.result).to.equal('failed');
      expect(result.message).to.include('Invalid CSRF token');
      expect(site.edits).to.deep.equal([]);
      expect(entries()['ירושלים']).to.include({ status: 'pending' });
      expect(site.requests.filter(request => request.params.meta === 'tokens')).to.have.lengthOf(2);
    });

    it('should say when the site does not take the page\'s title', async function() {
      wiki.pages.push({ id: 7, ns: 0, title: 'שם_[לא]_חוקי', latest: 700 });
      wiki.revisions.push({ id: 700, page: 7, parent: 0, timestamp: '20261206100000', local: true, text: 'x' });
      writeWiki();
      const results = await outbox.upload(['שם [לא] חוקי', 'ירושלים']);
      expect(results[0].result).to.equal('failed');
      expect(results[0].message).to.include('האתר לא קיבל את שם הדף');
      expect(results[1]).to.include({ result: 'uploaded' });
      expect(site.edits.map(edit => edit.title)).to.deep.equal(['ירושלים']);
    });

    it('should keep the upload, and bring the record up to it, should the app stop right after it kept it', async function() {
      // Stopped between keeping the upload and recording the site's revision
      const original = syncState.setPageRevision;
      syncState.setPageRevision = () => {
        throw new Error('stopped');
      };
      try {
        await outbox.upload(['ירושלים']);
      } finally {
        syncState.setPageRevision = original;
      }
      expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 101, siteRev: 1000 });
      expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(5000);
      expect(entries()).to.not.have.property('ירושלים');

      await outbox.scan();
      expect(syncState.readPages(tempDir)['ירושלים']).to.deep.equal({ rev: 1000, timestamp: site.pages['ירושלים'].timestamp });
      addRevision(1, { id: 102, timestamp: '20261208100000', text: 'שוב' });
      await outbox.scan();
      expect(entries()['ירושלים']).to.deep.include({ base: { rev: 1000, timestamp: site.pages['ירושלים'].timestamp }, status: 'pending', conflict: null });
    });

    it('should tell how the upload goes, title by title', async function() {
      const told = [];
      await outbox.upload(['ירושלים', 'בסיס לא ידוע', EXPERIMENTS], { onProgress: result => told.push([result.title, result.result]) });
      expect(told).to.deep.equal([
        ['ירושלים', 'sending'], ['ירושלים', 'uploaded'],
        ['בסיס לא ידוע', 'conflict'],
        [EXPERIMENTS, 'sending'], [EXPERIMENTS, 'uploaded']
      ]);
    });

    it('should send only the revision the user chose, and keep an edit made since pending', async function() {
      await outbox.scan();
      // Chosen at 101; edited again here before the upload
      addRevision(1, { id: 102, timestamp: '20261206100000', comment: 'שוב', text: 'טקסט שלא נבחר' });
      const results = await outbox.upload([{ title: 'ירושלים', localRev: 101 }, { title: EXPERIMENTS, localRev: 301 }]);
      expect(results.map(result => [result.title, result.result])).to.deep.equal([['ירושלים', 'changed'], [EXPERIMENTS, 'uploaded']]);
      expect(results[0].message).to.equal('העריכה השתנתה מאז שנבחרה. יש לעיין בה שוב');
      expect(site.edits.map(edit => edit.title)).to.deep.equal([EXPERIMENTS]);
      expect(entries()['ירושלים']).to.deep.include({ localRev: 102, status: 'pending', lastError: null });

      // Chosen again, at the revision shown now
      const again = await outbox.upload([{ title: 'ירושלים', localRev: 102 }]);
      expect(again.map(result => result.result)).to.deep.equal(['uploaded']);
      expect(site.edits.pop().text).to.equal('טקסט שלא נבחר');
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

  // A conflict resolved in the local wiki's own edit page (8 December 2026):
  // prepareResolution brings the site's current revision here; the user saves
  // in the edit page; the scan then takes the new local revision for a new
  // edit on that revision of the site, and only then
  describe('resolving a conflict in the local edit page', function() {
    // Mark the edit of `title` a conflict for `reason`, with `fields`
    function conflict(title, reason, fields = {}) {
      const kept = syncState.readOutbox(tempDir);
      Object.assign(kept.entries[title], { status: 'conflict', conflict: reason, ...fields });
      syncState.writeOutbox(tempDir, kept);
    }
    // A revision of the site imported over page 1 (newer than the edit), and
    // recorded with its SHA-1
    function imported(id = 102, siteRev = 5005, timestamp = '20261206090000') {
      addRevision(1, { id, timestamp, local: false, sha1: `sha1of${id}`, text: 'מהאתר, חדש' });
      const iso = `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}T${timestamp.slice(8, 10)}:${timestamp.slice(10, 12)}:${timestamp.slice(12, 14)}Z`;
      syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: siteRev, timestamp: iso, sha1: `sha1of${id}` }]);
    }

    describe('the scan', function() {
      for (const reason of ['changedOnSite', 'siteRevisionImported', 'newerImported']) {
        it(`should take a local revision made on the site's revision imported since for a new edit on it (${reason})`, async function() {
          await outbox.scan();
          conflict('ירושלים', reason, { includesDiscarded: true, afterMerge: true, sentUnconfirmed: true, lastError: { at: 'x', message: 'y' } });
          imported();
          await outbox.scan();
          // The import alone: still the conflict
          expect(entries()['ירושלים']).to.include({ status: 'conflict', conflict: reason });
          // Saved in the edit page: on the imported revision
          addRevision(1, { id: 103, timestamp: '20261208100000', comment: 'פתרון', text: 'ממוזג' });
          await outbox.scan();
          expect(entries()['ירושלים']).to.deep.include({
            localRev: 103,
            summary: 'פתרון',
            base: { rev: 5005, timestamp: '2026-12-06T09:00:00Z' },
            baseUnknown: false,
            baseLocalRev: 102,
            status: 'pending',
            conflict: null,
            includesDiscarded: false,
            afterMerge: false,
            sentUnconfirmed: false,
            lastError: null
          });
          expect(outbox.getStatus().entries.find(entry => entry.title === 'ירושלים')).to.include({ uploadable: true, resolvable: false });
        });
      }

      it('should keep the conflict of an edit made again without the import (still on the old base)', async function() {
        await outbox.scan();
        conflict('ירושלים', 'changedOnSite');
        addRevision(1, { id: 102, timestamp: '20261206100000', text: 'עוד' });
        // The record has its SHA-1: only the chain decides
        setRecord('ירושלים', { rev: 5000, timestamp: '2026-11-01T10:00:00Z', sha1: 'sha1of100' });
        await outbox.scan();
        expect(entries()['ירושלים']).to.include({ localRev: 102, status: 'conflict', conflict: 'changedOnSite' });
      });

      it('should keep the conflict of a revision made before the import, which the import went under', async function() {
        await outbox.scan();
        conflict('ירושלים', 'changedOnSite');
        addRevision(1, { id: 103, timestamp: '20261208100000', text: 'שמירה מוקדמת' });
        // An older revision of the site, imported under it
        wiki.revisions.push({ id: 102, page: 1, parent: 100, timestamp: '20261206090000', local: false, sha1: 'sha1of102', text: 'מהאתר' });
        writeWiki();
        syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5005, timestamp: '2026-12-06T09:00:00Z', sha1: 'sha1of102' }]);
        await outbox.scan();
        expect(entries()['ירושלים']).to.include({ localRev: 103, status: 'conflict', conflict: 'changedOnSite' });
      });

      it('should keep the conflict when another revision of the site was imported after the one the resolution was made on', async function() {
        await outbox.scan();
        conflict('ירושלים', 'changedOnSite');
        imported();
        addRevision(1, { id: 103, timestamp: '20261208100000', text: 'ממוזג' });
        // Imported again, under the resolution, before a scan
        wiki.revisions.push({ id: 104, page: 1, parent: 102, timestamp: '20261207090000', local: false, sha1: 'sha1of104', text: 'מהאתר, עוד' });
        writeWiki();
        syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5006, timestamp: '2026-12-07T09:00:00Z', sha1: 'sha1of104' }]);
        await outbox.scan();
        expect(entries()['ירושלים']).to.include({ localRev: 103, status: 'conflict' });
        expect(entries()['ירושלים'].base).to.deep.equal({ rev: 5000, timestamp: '2026-11-01T10:00:00Z' });
      });

      it('should take the revision of the record strictly: its time and its SHA-1 both', async function() {
        await outbox.scan();
        conflict('ירושלים', 'changedOnSite');
        imported();
        addRevision(1, { id: 103, timestamp: '20261208100000', text: 'ממוזג' });
        for (const record of [
          { rev: 5005, timestamp: '2026-12-06T09:00:00Z' },
          { rev: 5005, timestamp: '2026-12-06T09:00:00Z', sha1: 'another' },
          { rev: 5005, timestamp: '2026-12-06T09:00:01Z', sha1: 'sha1of102' }
        ]) {
          setRecord('ירושלים', record);
          await outbox.scan();
          expect(entries()['ירושלים'], JSON.stringify(record)).to.include({ status: 'conflict' });
        }
      });

      it('should not close a conflict that cannot be resolved by merging text', async function() {
        await outbox.scan();
        conflict('ירושלים', 'deletedOnSite');
        imported();
        addRevision(1, { id: 103, timestamp: '20261208100000', text: 'ממוזג' });
        await outbox.scan();
        expect(entries()['ירושלים']).to.include({ status: 'conflict', conflict: 'deletedOnSite' });
        expect(outbox.getStatus().entries.find(entry => entry.title === 'ירושלים').resolvable).to.be.false;
      });

      it('should keep the edit\'s own text when a null revision made on the site\'s revision is current, also after a newer import went under it', async function() {
        await outbox.scan();
        conflict('ירושלים', 'changedOnSite');
        imported();
        // A null revision on it (a protection, say): its text is its parent's
        addRevision(1, { id: 103, timestamp: '20261208100000', sha1: 'sha1of102', text: 'מהאתר, חדש' });
        await outbox.scan();
        expect(entries()['ירושלים']).to.include({ localRev: 101, status: 'conflict' });
        // A newer revision of the site, older than the null revision by the
        // clock: imported under it, and the record names it
        wiki.revisions.push({ id: 104, page: 1, parent: 102, timestamp: '20261207090000', local: false, sha1: 'sha1of104', text: 'מהאתר, חדש יותר' });
        writeWiki();
        syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5006, timestamp: '2026-12-07T09:00:00Z', sha1: 'sha1of104' }]);
        await outbox.scan();
        expect(entries()['ירושלים']).to.include({ localRev: 101, status: 'conflict' });
      });

      it('should take a revision made on the imported revision for an edit on it, for an edit whose base was unknown', async function() {
        await outbox.scan();
        expect(entries()['בסיס לא ידוע']).to.include({ conflict: 'baseUnknown' });
        addRevision(5, { id: 502, timestamp: '20261206090000', local: false, sha1: 'sha1of502', text: 'מהאתר' });
        syncState.recordPages(tempDir, [{ title: 'בסיס לא ידוע', revId: 9005, timestamp: '2026-12-06T09:00:00Z', sha1: 'sha1of502' }]);
        addRevision(5, { id: 503, timestamp: '20261208100000', text: 'הטקסט שלי' });
        await outbox.scan();
        expect(entries()['בסיס לא ידוע']).to.deep.include({ localRev: 503, base: { rev: 9005, timestamp: '2026-12-06T09:00:00Z' }, baseLocalRev: 502, status: 'pending' });
      });
    });

    describe('preparing it', function() {
      beforeEach(async function() {
        await login();
        site.pages = { 'ירושלים': { revid: 5000, timestamp: '2026-11-01T10:00:00Z', text: 'מהאתר' } };
        await outbox.scan();
      });

      it('should import the site\'s current revision, and give the edit page the edit on its base', async function() {
        conflict('ירושלים', 'changedOnSite');
        site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
        const notes = [];
        const prepared = await outbox.prepareResolution('ירושלים', { onProgress: note => notes.push(note) });
        expect(prepared).to.deep.equal({ title: 'ירושלים', text: 'עריכה מקומית', summary: 'תיקון קטן', editRevId: 100, againstCurrent: false, siteCopy: false });
        expect(notes[0]).to.equal('מייבא את הדף מהאתר...');
        // Asked which revision is current, then imported it
        expect(site.requests.filter(request => request.params.export === '1')).to.have.lengthOf(1);
        wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
        const top = revision(page(1).latest);
        expect(top).to.include({ local: false, text: 'מהאתר, חדש' });
        expect(syncState.readPages(tempDir)['ירושלים'].rev).to.equal(5005);
        expect(entries()['ירושלים']).to.include({ status: 'conflict', conflict: 'changedOnSite' });

        // Saved in the edit page (MediaWiki merged it): a new edit on 5005,
        // which goes up on it
        addRevision(1, { id: 900, timestamp: '20261208100000', comment: 'פתרון', text: 'ממוזג' });
        await outbox.scan();
        expect(entries()['ירושלים']).to.deep.include({ localRev: 900, base: { rev: 5005, timestamp: '2026-12-06T09:00:00Z' }, baseLocalRev: top.id, status: 'pending' });
        const [result] = await outbox.upload([{ title: 'ירושלים', localRev: 900 }]);
        expect(result).to.include({ result: 'uploaded', nochange: false });
        expect(site.edits[0]).to.include({ baserevid: '5005', text: 'ממוזג', summary: 'פתרון' });
      });

      it('should not import again a revision the record names already, but still ask the site which is current', async function() {
        conflict('ירושלים', 'siteRevisionImported');
        imported(102, 5005, '20261206090000');
        site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
        // The SHA-1 the local wiki gives for the imported text, as the record has it
        const hex = require('crypto').createHash('sha1').update('מהאתר, חדש', 'utf8').digest('hex');
        setRecord('ירושלים', { rev: 5005, timestamp: '2026-12-06T09:00:00Z', sha1: BigInt(`0x${hex}`).toString(36).padStart(31, '0') });
        const prepared = await outbox.prepareResolution('ירושלים');
        expect(prepared).to.include({ editRevId: 100, againstCurrent: false });
        expect(site.requests.filter(request => request.params.export === '1')).to.deep.equal([]);
        expect(site.requests.filter(request => request.params.prop === 'revisions' && request.params.titles === 'ירושלים')).to.have.lengthOf(1);
      });

      // An edit whose base was not known (which revision of the site its
      // local revision is): the owner's decision, 8 December 2026
      describe('of an edit whose base was not known', function() {
        const unknown = () => conflict('ירושלים', 'baseUnknown', { base: null, baseUnknown: true });
        const edits = () => maintenanceLog().filter(entry => entry.script === 'edit');

        it('should open the edit on the local revision it was made on, so that MediaWiki merges from it', async function() {
          unknown();
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(entries()['ירושלים']).to.include({ conflict: 'baseUnknown', baseLocalRev: 100 });
          expect(prepared).to.deep.equal({ title: 'ירושלים', text: 'עריכה מקומית', summary: 'תיקון קטן', editRevId: 100, againstCurrent: false, siteCopy: false });
        });

        it('should open it on a copy of the site\'s revision when that is older than the edit, still from the local revision it was made on', async function() {
          unknown();
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'מהאתר, ישן מהעריכה' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.include({ editRevId: 100, againstCurrent: false, siteCopy: true });
          expect(edits()).to.have.lengthOf(1);
        });

        it('should take an edit made on the text of the site\'s current revision for pending on it, with no form, and keep it so', async function() {
          unknown();
          // The site's current text is the text the edit was made on (100),
          // and its revision older than the edit: imported under it
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'מהאתר' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.deep.equal({ title: 'ירושלים', settled: 'pending', message: 'העריכה נעשתה על הטקסט של הגרסה הנוכחית שבאתר, ולכן אין התנגשות. היא ממתינה להעלאה' });
          expect(edits()).to.deep.equal([]);
          const pending = {
            localRev: 101, base: { rev: 5005, timestamp: '2026-12-03T09:00:00Z' }, baseUnknown: false, baseLocalRev: 100, status: 'pending', conflict: null
          };
          expect(entries()['ירושלים']).to.deep.include(pending);
          // The scans keep it, though the chain does not reach the record
          await outbox.scan();
          await outbox.scan();
          expect(entries()['ירושלים']).to.deep.include(pending);
          const [result] = await outbox.upload([{ title: 'ירושלים', localRev: 101 }]);
          expect(result).to.include({ result: 'uploaded' });
          expect(site.edits[0]).to.include({ baserevid: '5005', text: 'עריכה מקומית' });
        });

        it('should go through the form when the text the edit was made on is the site\'s, but the site\'s revision was imported on top of the edit', async function() {
          unknown();
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.include({ editRevId: 100, againstCurrent: false });
          expect(entries()['ירושלים']).to.include({ status: 'conflict' });
        });

        it('should not take the text of another local revision for the one the edit was made on', async function() {
          unknown();
          // Another revision of the page has the site's text; the edit's own
          // base (100) does not
          wiki.revisions.push({ id: 99, page: 1, parent: 0, timestamp: '20261001100000', local: false, text: 'מהאתר, אחר' });
          writeWiki();
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'מהאתר, אחר' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.include({ editRevId: 100, againstCurrent: false, siteCopy: true });
          expect(entries()['ירושלים']).to.include({ status: 'conflict', conflict: 'baseUnknown' });
        });

        it('should take an edit whose text is the site\'s current one for uploaded, with no form', async function() {
          unknown();
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'עריכה מקומית' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.deep.equal({ title: 'ירושלים', settled: 'uploaded', message: 'הטקסט של העריכה זהה לגרסה הנוכחית שבאתר, ולכן אין מה להעלות. העריכה הוסרה מהרשימה' });
          expect(entries()['ירושלים']).to.be.undefined;
          // The site's revision is on top here (newer): the edit stays off the list
          await outbox.scan();
          expect(entries()['ירושלים']).to.be.undefined;
        });

        it('should open the edit against the current revision when no local revision it was made on is here', async function() {
          // The revision it was made on is gone from the local wiki
          wiki.revisions = wiki.revisions.filter(entry => entry.id !== 100);
          writeWiki();
          await outbox.scan();
          unknown();
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
          const prepared = await outbox.prepareResolution('ירושלים');
          wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
          expect(prepared).to.deep.include({ againstCurrent: true, editRevId: page(1).latest });
        });

        it('should take the edit for made on the site\'s text for any conflict, not only one whose base was not known', async function() {
          conflict('ירושלים', 'changedOnSite');
          // The site's text went back to the edit's base (100), older than the edit
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'מהאתר' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.include({ settled: 'pending' });
          expect(entries()['ירושלים']).to.deep.include({ base: { rev: 5005, timestamp: '2026-12-03T09:00:00Z' }, baseLocalRev: 100, status: 'pending', conflict: null });
          expect(edits()).to.deep.equal([]);
        });

        it('should not take a revision of another page for the one the edit was made on (no merge from it, and no settling on its text)', async function() {
          // Kept as it is by the scans (a conflict whose base is known): 400
          // is a revision of another page, with the site's text
          conflict('ירושלים', 'changedOnSite', { baseLocalRev: 400 });
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'כמו באתר' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.not.have.property('settled');
          expect(prepared).to.include({ againstCurrent: true, siteCopy: true });
          expect(prepared.editRevId).to.not.equal(400);
          expect(entries()['ירושלים']).to.include({ status: 'conflict' });
        });

        it('should not open the edit page on a revision of another page, whose text is another', async function() {
          conflict('ירושלים', 'changedOnSite', { baseLocalRev: 400 });
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
          const prepared = await outbox.prepareResolution('ירושלים');
          wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
          expect(prepared).to.include({ againstCurrent: true, editRevId: page(1).latest });
        });

        it('should reject, not open the form for an overwrite, when the revision the edit was made on cannot be read', async function() {
          conflict('ירושלים', 'changedOnSite');
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
          // The instance outbox.js uses (other tests load the modules afresh)
          const { localWiki } = outbox._internal;
          const original = localWiki.revisionText;
          localWiki.revisionText = async revId => {
            if (revId === 100) {
              localWiki.revisionText = original;
              throw new Error('fetch failed');
            }
            return original(revId);
          };
          let error;
          try {
            await outbox.prepareResolution('ירושלים').catch(caught => { error = caught; });
          } finally {
            localWiki.revisionText = original;
          }
          expect(error && error.message).to.equal('fetch failed');
        });

        it('should refuse to settle an edit that changed since the resolution began', async function() {
          conflict('ירושלים', 'changedOnSite');
          const began = entries()['ירושלים'];
          addRevision(1, { id: 150, timestamp: '20261206100000', text: 'עוד עריכה' });
          const hex = require('crypto').createHash('sha1').update('מהאתר', 'utf8').digest('hex');
          const record = { rev: 5000, timestamp: '2026-11-01T10:00:00Z', sha1: BigInt(`0x${hex}`).toString(36).padStart(31, '0') };
          setRecord('ירושלים', record);
          let error;
          await outbox._internal.settleHere(began, record).catch(caught => { error = caught; });
          expect(error && error.message).to.equal('העריכה השתנתה מאז שהתחיל הפתרון. יש לעיין בה שוב');
        });

        it('should take an edit the import showed the base of (its record had no SHA-1, and the site did not change) for pending, with no form', async function() {
          const sha1 = BigInt(`0x${require('crypto').createHash('sha1').update('מהאתר', 'utf8').digest('hex')}`).toString(36).padStart(31, '0');
          // The local wiki has the site's revision (so the import skips it),
          // but the record does not say which it is
          wiki.revisions.find(entry => entry.id === 100).sha1 = sha1;
          writeWiki();
          setRecord('ירושלים', { rev: 5000, timestamp: '2026-11-01T10:00:00Z' });
          unknown();
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.include({ settled: 'pending' });
          expect(entries()['ירושלים']).to.deep.include({ base: { rev: 5000, timestamp: '2026-11-01T10:00:00Z' }, status: 'pending', conflict: null });
          // Imported, and skipped: no second revision of the site
          expect(site.requests.filter(request => request.params.export === '1')).to.have.lengthOf(1);
          wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8'));
          expect(wiki.revisions.filter(entry => entry.page === 1).map(entry => entry.id)).to.deep.equal([100, 101]);
        });
      });

      // The site's revision M older than the local edit by the clock: the
      // import puts it under the edit, so its text is put on top as a copy C
      describe('when the site\'s revision is older than the local edit', function() {
        const OLD = 'מהאתר, ישן מהעריכה';
        const edits = () => maintenanceLog().filter(entry => entry.script === 'edit');
        const reread = () => { wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8')); };
        const status = () => outbox.getStatus().entries.find(entry => entry.title === 'ירושלים');
        async function prepare() {
          conflict('ירושלים', 'changedOnSite');
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: OLD };
          const notes = [];
          const prepared = await outbox.prepareResolution('ירושלים', { onProgress: note => notes.push(note) });
          reread();
          return { prepared, notes, copy: revision(page(1).latest) };
        }

        it('should copy its text on top, as the system user\'s revision, and open the edit page on the edit\'s base', async function() {
          const { prepared, notes, copy } = await prepare();
          expect(prepared).to.deep.equal({ title: 'ירושלים', text: 'עריכה מקומית', summary: 'תיקון קטן', editRevId: 100, againstCurrent: false, siteCopy: true });
          expect(notes).to.include('מציג את הגרסה שבאתר בדף המקומי...');
          // On the local edit, the site's text exactly
          expect(copy).to.include({ parent: 101, user: 'Maintenance script', comment: 'הגרסה שבאתר (לפתרון התנגשות)', text: OLD });
          const [edit] = edits();
          expect(edit.args.slice(-5)).to.deep.equal(['--summary', 'הגרסה שבאתר (לפתרון התנגשות)', '--nocreate', '--', 'ירושלים']);
          expect(edit.input).to.equal(OLD);
          // Remembered as standing for the site's revision, by page
          const record = syncState.readPages(tempDir)['ירושלים'];
          expect(syncState.readOutbox(tempDir).siteCopies).to.deep.equal({ 1: { localRev: copy.id, siteRev: 5005, siteTimestamp: '2026-12-03T09:00:00Z', sha1: record.sha1 } });
          // The edit stays a conflict, and says what the page shows
          await outbox.scan();
          expect(entries()['ירושלים']).to.include({ localRev: 101, status: 'conflict', showsSiteCopy: true });
          expect(status()).to.include({ showsSiteCopy: true, resolvable: true });
        });

        it('should take the resolution saved on the copy for an edit on the site\'s revision, and upload it on it', async function() {
          const { copy } = await prepare();
          addRevision(1, { id: 900, timestamp: '20261208100000', comment: 'פתרון', text: 'ממוזג' });
          await outbox.scan();
          expect(entries()['ירושלים']).to.deep.include({
            localRev: 900, summary: 'פתרון', base: { rev: 5005, timestamp: '2026-12-03T09:00:00Z' }, baseUnknown: false, baseLocalRev: copy.id,
            status: 'pending', conflict: null, includesDiscarded: false, afterMerge: false, showsSiteCopy: false
          });
          const [result] = await outbox.upload([{ title: 'ירושלים', localRev: 900 }]);
          expect(result).to.include({ result: 'uploaded', nochange: false });
          expect(site.edits[0]).to.include({ baserevid: '5005', text: 'ממוזג', summary: 'פתרון' });
          // Then the anchor, as for every upload
          expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 900 });
          expect(entries()['ירושלים']).to.be.undefined;
        });

        it('should keep the conflict when the copy no longer stands for the revision the record names', async function() {
          const { copy } = await prepare();
          addRevision(1, { id: 900, timestamp: '20261208100000', text: 'ממוזג' });
          // No copy remembered (or another): the base is not known
          const kept = syncState.readOutbox(tempDir);
          kept.siteCopies = {};
          syncState.writeOutbox(tempDir, kept);
          await outbox.scan();
          expect(entries()['ירושלים']).to.include({ localRev: 900, status: 'conflict' });
          kept.siteCopies = { 1: { localRev: copy.id, siteRev: 5005, siteTimestamp: '2026-12-03T09:00:00Z', sha1: 'another' } };
          syncState.writeOutbox(tempDir, kept);
          await outbox.scan();
          expect(entries()['ירושלים']).to.include({ localRev: 900, status: 'conflict' });
        });

        it('should take the copy that is there when resolving again, never make a second one', async function() {
          const { copy } = await prepare();
          // Left without saving: the copy stays on top
          const again = await outbox.prepareResolution('ירושלים');
          expect(again).to.include({ editRevId: 100, siteCopy: true });
          reread();
          expect(page(1).latest).to.equal(copy.id);
          expect(edits()).to.have.lengthOf(1);
          // Stopped before the copy was remembered: known by its user and SHA-1
          const kept = syncState.readOutbox(tempDir);
          kept.siteCopies = {};
          syncState.writeOutbox(tempDir, kept);
          await outbox.prepareResolution('ירושלים');
          expect(edits()).to.have.lengthOf(1);
          expect(syncState.readOutbox(tempDir).siteCopies[1]).to.include({ localRev: copy.id, siteRev: 5005 });
        });

        it('should copy a newer revision of the site imported while the copy is on top, over it', async function() {
          const { copy } = await prepare();
          // Newer on the site, yet older than the edit: imported under it too
          site.pages['ירושלים'] = { revid: 5006, timestamp: '2026-12-04T09:00:00Z', text: 'מהאתר, עוד' };
          await outbox.prepareResolution('ירושלים');
          reread();
          const second = revision(page(1).latest);
          expect(second).to.include({ parent: copy.id, user: 'Maintenance script', text: 'מהאתר, עוד' });
          expect(syncState.readOutbox(tempDir).siteCopies[1]).to.include({ localRev: second.id, siteRev: 5006 });
          // A resolution saved on the first copy is not on the current revision
          expect(edits()).to.have.lengthOf(2);
        });

        it('should save nothing when saving would change the site\'s text', async function() {
          conflict('ירושלים', 'changedOnSite');
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'חתימה: ~~~~' };
          let error;
          await outbox.prepareResolution('ירושלים').catch(caught => { error = caught; });
          expect(error.message).to.include('היה משנה את הטקסט');
          expect(edits()).to.deep.equal([]);
          expect(syncState.readOutbox(tempDir).siteCopies).to.deep.equal({});
          expect(entries()['ירושלים']).to.include({ status: 'conflict', localRev: 101 });
        });

        it('should not remember a copy whose text came out other than the site\'s', async function() {
          wiki.editChanges = true;
          writeWiki();
          conflict('ירושלים', 'changedOnSite');
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: OLD };
          let error;
          await outbox.prepareResolution('ירושלים').catch(caught => { error = caught; });
          // Saved, but not the site's text: left on top, and said so
          expect(error.message).to.include('נשמרה גרסה שהטקסט שלה שונה מהגרסה שבאתר');
          expect(syncState.readOutbox(tempDir).siteCopies).to.deep.equal({});
          // The revision saved is no copy: the conflict stays, and says nothing of it
          await outbox.scan();
          expect(entries()['ירושלים']).to.include({ status: 'conflict', showsSiteCopy: false });
        });

        it('should let the edit be given up with the copy on top', async function() {
          await prepare();
          await outbox.discard('ירושלים');
          await outbox.scan();
          expect(entries()['ירושלים']).to.be.undefined;
        });

        it('should not take the copy for the site\'s revision under another title (the page moved here), whose record does not name it', async function() {
          const { copy } = await prepare();
          // Moved here to a title the app has no record of: the move leaves a
          // revision of the user on the copy
          reread();
          page(1).title = 'ירושלים_העתיקה';
          writeWiki();
          addRevision(1, { id: 900, timestamp: '20261208100000', comment: 'העברה', text: OLD, sha1: syncState.readPages(tempDir)['ירושלים'].sha1 });
          await outbox.scan();
          expect(entries()['ירושלים העתיקה']).to.include({ localRev: 900, baseUnknown: true, status: 'conflict', conflict: 'baseUnknown', baseLocalRev: copy.id });
          expect(entries()['ירושלים העתיקה'].base).to.be.null;
        });

        it('should keep the conflict, with the edit\'s own text, when the revision on the copy has the site\'s text (a null revision)', async function() {
          await prepare();
          // A protection, or a move away and back: a revision of the user, with the copy's text
          addRevision(1, { id: 900, timestamp: '20261208100000', comment: 'הגנה', text: OLD, sha1: syncState.readPages(tempDir)['ירושלים'].sha1 });
          await outbox.scan();
          expect(entries()['ירושלים']).to.include({ localRev: 101, status: 'conflict', summary: 'תיקון קטן' });
        });

        it('should look at the edit first: a revision made since the screen showed it is the one resolved, and the copy goes over it', async function() {
          conflict('ירושלים', 'changedOnSite');
          // Saved again in the wiki, not yet seen by a scan
          addRevision(1, { id: 150, timestamp: '20261206100000', comment: 'עוד', text: 'עריכה מקומית, שוב' });
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: OLD };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.include({ text: 'עריכה מקומית, שוב', siteCopy: true });
          reread();
          expect(revision(page(1).latest)).to.include({ parent: 150, user: 'Maintenance script', text: OLD });
          expect(entries()['ירושלים']).to.include({ localRev: 150, status: 'conflict', showsSiteCopy: true });
        });

        it('should save no copy over a revision that is not the edit', async function() {
          await outbox.scan();
          conflict('ירושלים', 'changedOnSite');
          addRevision(1, { id: 150, timestamp: '20261206100000', text: 'עריכה מאוחרת' });
          syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5005, timestamp: '2026-12-03T09:00:00Z', sha1: 'whatever' }]);
          let error;
          await outbox._internal.bringSiteRevisionUp(entries()['ירושלים'], syncState.readPages(tempDir)['ירושלים'], () => {}).catch(caught => { error = caught; });
          expect(error.message).to.include('גרסה חדשה מהעריכה');
          expect(edits()).to.deep.equal([]);
        });

        it('should take an edit whose text is the site\'s already for uploaded: nothing to upload, and nothing saved', async function() {
          conflict('ירושלים', 'changedOnSite');
          site.pages['ירושלים'] = { revid: 5005, timestamp: '2026-12-03T09:00:00Z', text: 'עריכה מקומית' };
          const prepared = await outbox.prepareResolution('ירושלים');
          expect(prepared).to.deep.include({ settled: 'uploaded' });
          expect(prepared.message).to.include('זהה לגרסה הנוכחית שבאתר');
          expect(edits()).to.deep.equal([]);
          expect(entries()['ירושלים']).to.be.undefined;
          expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.deep.equal({ localRev: 101, siteRev: 5005, siteTimestamp: '2026-12-03T09:00:00Z' });
          // And it stays so
          await outbox.scan();
          expect(entries()['ירושלים']).to.be.undefined;
        });

        it('should still take the edit for uploaded when its text is found to be the site\'s only as the copy is made', async function() {
          await outbox.scan();
          conflict('ירושלים', 'changedOnSite');
          const hex = require('crypto').createHash('sha1').update('עריכה מקומית', 'utf8').digest('hex');
          syncState.recordPages(tempDir, [{ title: 'ירושלים', revId: 5005, timestamp: '2026-12-03T09:00:00Z', sha1: BigInt(`0x${hex}`).toString(36).padStart(31, '0') }]);
          const made = await outbox._internal.bringSiteRevisionUp(entries()['ירושלים'], syncState.readPages(tempDir)['ירושלים'], () => {});
          expect(made).to.deep.equal({ sameText: true });
          expect(edits()).to.deep.equal([]);
          expect(syncState.readOutbox(tempDir).anchors['ירושלים']).to.include({ localRev: 101, siteRev: 5005 });
        });

        // A page of its own, edited here, in conflict with an older revision of the site
        async function pageInConflict(id, ns, name, title, siteText) {
          wiki.pages.push({ id, ns, title: name, latest: id * 100 + 1 });
          wiki.revisions.push({ id: id * 100, page: id, parent: 0, timestamp: '20261101100000', local: false, text: 'בסיס' },
            { id: id * 100 + 1, page: id, parent: id * 100, timestamp: '20261205100000', local: true, comment: 'עריכה', text: 'עריכה מקומית בדף' });
          writeWiki();
          setRecord(title, { rev: 9100 + id, timestamp: '2026-11-01T10:00:00Z' });
          await outbox.scan();
          conflict(title, 'changedOnSite');
          site.pages[title] = { revid: 9200 + id, timestamp: '2026-12-03T09:00:00Z', text: siteText };
        }

        it('should ask for the pre-save transform under the title\'s own content model (a Lua module has none)', async function() {
          const lua = '-- ~~~~\nreturn {}';
          await pageInConflict(6, 828, 'בדיקה', 'יחידה:בדיקה', lua);
          const prepared = await outbox.prepareResolution('יחידה:בדיקה');
          expect(prepared).to.include({ siteCopy: true });
          reread();
          expect(revision(page(6).latest)).to.include({ user: 'Maintenance script', text: lua });
        });

        it('should give edit.php a title that starts with "-" as a title, not an option', async function() {
          await pageInConflict(7, 0, '-מקף', '-מקף', 'מהאתר, ישן');
          const prepared = await outbox.prepareResolution('-מקף');
          expect(prepared).to.include({ siteCopy: true });
          expect(edits().pop().args.slice(-2)).to.deep.equal(['--', '-מקף']);
          reread();
          expect(revision(page(7).latest)).to.include({ user: 'Maintenance script', text: 'מהאתר, ישן' });
        });
      });

      it('should say why, and do nothing, when it cannot be prepared', async function() {
        const fails = async () => {
          let error = null;
          await outbox.prepareResolution('ירושלים').catch(caught => { error = caught; });
          return error && error.message;
        };
        // Not a conflict
        expect(await fails()).to.include('אי אפשר לפתור');
        conflict('ירושלים', 'deletedOnSite');
        expect(await fails()).to.include('אי אפשר לפתור');
        conflict('ירושלים', 'changedOnSite', { conflict: 'changedOnSite' });
        // Deleted on the site
        delete site.pages['ירושלים'];
        expect(await fails()).to.include('הדף לא נמצא באתר');
        // A stale export
        site.pages['ירושלים'] = { revid: 5005, parentid: 5000, timestamp: '2026-12-06T09:00:00Z', text: 'מהאתר, חדש' };
        site.historyInfo[5000] = { revid: 5000, parentid: 0, timestamp: '2026-11-01T10:00:00Z', title: 'ירושלים', text: 'מהאתר' };
        site.exportStale = ['ירושלים'];
        expect(await fails()).to.include('גרסה ישנה');
        site.exportStale = [];
        // Not logged in
        account.logout();
        expect(await fails()).to.include('להתחבר');
        expect(site.requests.filter(request => request.params.export === '1')).to.have.lengthOf(1);
        expect(entries()['ירושלים']).to.include({ status: 'conflict', localRev: 101 });
        let missing = null;
        await outbox.prepareResolution('לא קיים').catch(caught => { missing = caught; });
        expect(missing.message).to.include('אין בדף הזה עריכה');
      });
    });
  });
});
