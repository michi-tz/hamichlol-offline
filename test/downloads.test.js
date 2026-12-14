// Downloading and unpacking the servers, against a local HTTP server that
// hands out small zip files shaped like the real downloads.

const { describe, it, before, after, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const http = require('http');
const path = require('path');
const AdmZip = require('adm-zip');

const {
  FAKE_DB_SERVER,
  CAN_RUN_FAKE_PROGRAMS,
  installFakeProgram,
  makeTempDir,
  removeDir,
  setEnv,
  tarGzOf
} = require('./helpers');
const { DOWNLOADS, EXTENSION_DOWNLOADS } = require('../src/versions');
const wikiSettings = require('../src/wiki-settings');
const { setDataPath, getPaths, getStatus, downloadServers, stopServers, updateDownloadedExtensions, _internal } = require('../src/server-manager');

// Read with Unix line endings whatever the checkout converted them to
const PHP_INI_DEVELOPMENT = Buffer.from(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'php.ini-development'), 'utf8').replace(/\r\n/g, '\n')
);
function zipOf(entries) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content));
  }
  return zip.toBuffer();
}

describe('Downloads', function() {
  this.timeout(30000);

  let tempDir;
  let server;
  let baseUrl;
  let files;       // URL path -> zip buffer (missing = 404)
  let requests;    // URL paths requested, in order
  let redirects;   // URL path -> path it redirects to
  let truncated;   // URL paths whose download is cut off half-way
  let limited;     // URL paths answered with 429 Too Many Requests
  let userAgents;  // the User-Agent of each request, in order
  let endless;     // URL path -> { declared (a Content-Length, or none), sent (bytes), closed }:
                   // answered with zeros that never end
  let restoreEnv;
  let savedUrls;
  let savedPhpReleases;
  let savedMediaWikiReleases;

  before(async function() {
    server = http.createServer((request, response) => {
      requests.push(request.url);
      userAgents.push(request.headers['user-agent']);
      if (limited.has(request.url)) {
        response.writeHead(429, { 'Retry-After': '600', 'Content-Type': 'text/plain' });
        response.end('We suspect this request is automated');
        return;
      }
      if (redirects[request.url]) {
        response.writeHead(302, { Location: redirects[request.url] });
        response.end();
        return;
      }
      const stream = endless[request.url];
      if (stream) {
        response.writeHead(200, { 'Content-Type': 'application/gzip', ...(stream.declared ? { 'Content-Length': stream.declared } : {}) });
        const chunk = Buffer.alloc(1024 * 1024);
        response.on('close', () => { stream.closed = true; });
        const more = () => {
          if (stream.closed || response.destroyed) {
            return;
          }
          stream.sent += chunk.length;
          response.write(chunk, () => setImmediate(more));
        };
        more();
        return;
      }
      const body = files[request.url];
      if (!body) {
        response.statusCode = 404;
        response.end('not found');
        return;
      }
      response.setHeader('Content-Type', 'application/zip');
      if (truncated.has(request.url)) {
        // Promise the whole file, send half and cut the connection
        response.setHeader('Content-Length', body.length);
        response.write(body.subarray(0, Math.floor(body.length / 2)), () => response.destroy());
        return;
      }
      response.end(body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async function() {
    await new Promise(resolve => server.close(resolve));
    process.env.DEV_MODE = 'true';
  });

  beforeEach(function() {
    restoreEnv = setEnv({ DEV_MODE: 'false', HAMICHLOL_USE_SYSTEM: 'false' });
    tempDir = makeTempDir('download');
    setDataPath(tempDir);
    files = {};
    requests = [];
    redirects = {};
    truncated = new Set();
    limited = new Set();
    userAgents = [];
    endless = {};
    savedUrls = {};
    for (const [name, entry] of Object.entries(DOWNLOADS)) {
      savedUrls[name] = entry.urls;
    }
    savedPhpReleases = DOWNLOADS.php.releases;
    savedMediaWikiReleases = DOWNLOADS.mediawiki.releases;
    // Most tests are about the pinned release; the lists are tested on their own below
    DOWNLOADS.php.releases = null;
    DOWNLOADS.mediawiki.releases = null;
  });

  afterEach(async function() {
    await stopServers();
    for (const [name, urls] of Object.entries(savedUrls)) {
      DOWNLOADS[name].urls = urls;
    }
    DOWNLOADS.php.releases = savedPhpReleases;
    DOWNLOADS.mediawiki.releases = savedMediaWikiReleases;
    restoreEnv();
    removeDir(tempDir);
  });

  describe('Downloading and extracting one archive', function() {
    const { downloadAndExtract } = _internal;

    it('should extract the archive into the target folder', async function() {
      files['/a.zip'] = zipOf({ 'one.txt': '1', 'sub/two.txt': '2' });
      const target = path.join(tempDir, 'out');

      await downloadAndExtract([`${baseUrl}/a.zip`], target);

      expect(fs.readFileSync(path.join(target, 'one.txt'), 'utf8')).to.equal('1');
      expect(fs.readFileSync(path.join(target, 'sub', 'two.txt'), 'utf8')).to.equal('2');
    });

    it('should leave no zip or partial folder behind', async function() {
      files['/a.zip'] = zipOf({ 'one.txt': '1' });
      const target = path.join(tempDir, 'out');

      await downloadAndExtract([`${baseUrl}/a.zip`], target);

      expect(fs.readdirSync(tempDir)).to.deep.equal(['out']);
    });

    it('should strip the single top-level folder when asked to', async function() {
      files['/a.zip'] = zipOf({ 'product-1.2.3/index.php': 'x', 'product-1.2.3/lib/a.php': 'y' });
      const target = path.join(tempDir, 'out');

      await downloadAndExtract([`${baseUrl}/a.zip`], target, { stripRootFolder: true });

      expect(fs.readdirSync(target).sort()).to.deep.equal(['index.php', 'lib']);
    });

    it('should keep the layout when there is more than one top-level entry', async function() {
      files['/a.zip'] = zipOf({ 'a/one.txt': '1', 'b/two.txt': '2' });
      const target = path.join(tempDir, 'out');

      await downloadAndExtract([`${baseUrl}/a.zip`], target, { stripRootFolder: true });

      expect(fs.readdirSync(target).sort()).to.deep.equal(['a', 'b']);
    });

    it('should fall back to the next URL when one is unavailable', async function() {
      files['/archive/a.zip'] = zipOf({ 'one.txt': '1' });
      const target = path.join(tempDir, 'out');

      await downloadAndExtract([`${baseUrl}/current/a.zip`, `${baseUrl}/archive/a.zip`], target);

      expect(requests).to.deep.equal(['/current/a.zip', '/archive/a.zip']);
      expect(fs.existsSync(path.join(target, 'one.txt'))).to.be.true;
    });

    it('should not try further URLs once one worked', async function() {
      files['/current/a.zip'] = zipOf({ 'one.txt': '1' });

      await downloadAndExtract([`${baseUrl}/current/a.zip`, `${baseUrl}/archive/a.zip`], path.join(tempDir, 'out'));

      expect(requests).to.deep.equal(['/current/a.zip']);
    });

    it('should fail without leaving anything behind when no URL works', async function() {
      const target = path.join(tempDir, 'out');

      const error = await downloadAndExtract([`${baseUrl}/x.zip`, `${baseUrl}/y.zip`], target)
        .then(() => null, failure => failure);

      expect(error).to.be.an('error');
      expect(requests).to.deep.equal(['/x.zip', '/y.zip']);
      expect(fs.readdirSync(tempDir)).to.deep.equal([]);
    });

    it('should fail on a file that is not a zip archive, leaving nothing behind', async function() {
      files['/a.zip'] = Buffer.from('<html>captive portal</html>');
      const target = path.join(tempDir, 'out');

      const error = await downloadAndExtract([`${baseUrl}/a.zip`], target).then(() => null, failure => failure);

      expect(error).to.be.an('error');
      expect(fs.readdirSync(tempDir)).to.deep.equal([]);
    });

    it('should follow redirects', async function() {
      files['/real.zip'] = zipOf({ 'one.txt': '1' });
      redirects['/moved.zip'] = '/real.zip';
      const target = path.join(tempDir, 'out');

      await downloadAndExtract([`${baseUrl}/moved.zip`], target);

      expect(requests).to.deep.equal(['/moved.zip', '/real.zip']);
      expect(fs.existsSync(path.join(target, 'one.txt'))).to.be.true;
    });

    it('should say which HTTP error a failed download got', async function() {
      const error = await downloadAndExtract([`${baseUrl}/gone.zip`], path.join(tempDir, 'out'))
        .then(() => null, failure => failure);

      expect(error.message).to.include('404');
    });

    it('should fail when the connection drops in the middle of a file', async function() {
      truncated.add('/a.zip');
      files['/a.zip'] = zipOf({ 'one.txt': '1' });
      const target = path.join(tempDir, 'out');

      const error = await downloadAndExtract([`${baseUrl}/a.zip`], target).then(() => null, failure => failure);

      expect(error).to.be.an('error');
      expect(fs.readdirSync(tempDir)).to.deep.equal([]);
    });

    // An antivirus scanning a file that was just written can keep it locked
    describe('Files locked by another program (Windows)', function() {
      let platform;
      let restoreFs;
      let savedRetry;

      // Make fs[method] fail with `code` for paths ending in `suffix`, `times` times
      function lockFor(method, suffix, times, code = 'EPERM') {
        const original = fs[method];
        const calls = { failed: 0 };
        fs[method] = function(target, ...rest) {
          if (String(target).endsWith(suffix) && calls.failed < times) {
            calls.failed += 1;
            throw Object.assign(new Error(`${code}: operation not permitted, ${method} '${target}'`), { code });
          }
          return original.call(this, target, ...rest);
        };
        restoreFs = () => {
          fs[method] = original;
        };
        return calls;
      }

      beforeEach(function() {
        platform = Object.getOwnPropertyDescriptor(process, 'platform');
        savedRetry = { ..._internal.lockRetry };
        Object.assign(_internal.lockRetry, { attempts: 5, delayMs: 10 });
        files['/a.zip'] = zipOf({ 'product-1.0/index.php': 'x' });
      });

      afterEach(function() {
        Object.defineProperty(process, 'platform', platform);
        Object.assign(_internal.lockRetry, savedRetry);
        if (restoreFs) {
          restoreFs();
          restoreFs = null;
        }
      });

      const asWindows = () => Object.defineProperty(process, 'platform', { value: 'win32' });
      const asLinux = () => Object.defineProperty(process, 'platform', { value: 'linux' });

      it('should never need to read the archive back from disk', async function() {
        asWindows();
        // Even a file that stays locked for good does not matter
        const calls = lockFor('readFileSync', '.zip', Infinity);
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.zip`], target, { stripRootFolder: true });

        expect(calls.failed).to.equal(0);
        expect(fs.readdirSync(target)).to.deep.equal(['index.php']);
        expect(fs.readdirSync(tempDir)).to.deep.equal(['out']);
      });

      it('should wait for an extracted folder that cannot be moved yet', async function() {
        asWindows();
        const calls = lockFor('renameSync', 'product-1.0', 3, 'EBUSY');
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.zip`], target, { stripRootFolder: true });

        expect(calls.failed).to.equal(3);
        expect(fs.readdirSync(target)).to.deep.equal(['index.php']);
        expect(fs.readdirSync(tempDir)).to.deep.equal(['out']);
      });

      it('should explain a lock that does not go away, and leave nothing behind', async function() {
        asWindows();
        const calls = lockFor('renameSync', 'product-1.0', Infinity);
        const target = path.join(tempDir, 'out');

        const error = await downloadAndExtract([`${baseUrl}/a.zip`], target, { stripRootFolder: true })
          .then(() => null, failure => failure);

        expect(calls.failed).to.equal(5);
        expect(error.code).to.equal('EPERM');
        expect(error.message).to.include(target).and.to.include('אנטי-וירוס');
        expect(fs.readdirSync(tempDir)).to.deep.equal([]);
      });

      it('should not retry on other systems, where these errors mean a real permission problem', async function() {
        asLinux();
        const calls = lockFor('renameSync', 'product-1.0', Infinity);

        const error = await downloadAndExtract([`${baseUrl}/a.zip`], path.join(tempDir, 'out'), { stripRootFolder: true })
          .then(() => null, failure => failure);

        expect(calls.failed).to.equal(1);
        expect(error.code).to.equal('EPERM');
      });

      it('should not retry errors that are not locks', async function() {
        asWindows();
        const calls = lockFor('renameSync', 'product-1.0', Infinity, 'ENOSPC');

        const error = await downloadAndExtract([`${baseUrl}/a.zip`], path.join(tempDir, 'out'), { stripRootFolder: true })
          .then(() => null, failure => failure);

        expect(calls.failed).to.equal(1);
        expect(error.code).to.equal('ENOSPC');
      });
    });

    it('should replace an existing target folder completely', async function() {
      const target = path.join(tempDir, 'out');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'stale.txt'), 'old');
      files['/a.zip'] = zipOf({ 'one.txt': '1' });

      await downloadAndExtract([`${baseUrl}/a.zip`], target);

      expect(fs.readdirSync(target)).to.deep.equal(['one.txt']);
    });

    it('should keep the existing target when the download fails', async function() {
      const target = path.join(tempDir, 'out');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'keep.txt'), 'old');

      await downloadAndExtract([`${baseUrl}/missing.zip`], target).catch(() => {});

      expect(fs.readdirSync(target)).to.deep.equal(['keep.txt']);
    });

    it('should clean up leftovers of an interrupted earlier download', async function() {
      const target = path.join(tempDir, 'out');
      fs.mkdirSync(`${target}.partial`);
      fs.writeFileSync(path.join(`${target}.partial`, 'half.txt'), 'x');
      fs.writeFileSync(`${target}.zip`, 'truncated');
      files['/a.zip'] = zipOf({ 'one.txt': '1' });

      await downloadAndExtract([`${baseUrl}/a.zip`], target);

      expect(fs.readdirSync(tempDir)).to.deep.equal(['out']);
      expect(fs.readdirSync(target)).to.deep.equal(['one.txt']);
    });

    describe('A .tar.gz archive (Gerrit\'s branch archives)', function() {
      const longName = `${'deep/'.repeat(25)}file.txt`;

      it('should extract one whose files are at its root, long names included', async function() {
        files['/a.tar.gz'] = tarGzOf({ 'extension.json': '{}', 'i18n/': '', 'i18n/he.json': 'he', [longName]: 'long' });
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz', stripRootFolder: true });

        expect(fs.readdirSync(target).sort()).to.deep.equal(['deep', 'extension.json', 'i18n']);
        expect(fs.readFileSync(path.join(target, 'i18n', 'he.json'), 'utf8')).to.equal('he');
        expect(fs.readFileSync(path.join(target, ...longName.split('/')), 'utf8')).to.equal('long');
        expect(fs.readdirSync(tempDir)).to.deep.equal(['out']);
      });

      it('should still strip a single top-level folder when asked to', async function() {
        files['/a.tar.gz'] = tarGzOf({ 'top/': '', 'top/extension.json': '{}' });
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz', stripRootFolder: true });

        expect(fs.readdirSync(target)).to.deep.equal(['extension.json']);
      });

      it('should read an archive that arrives already unpacked from gzip', async function() {
        files['/a.tar.gz'] = tarGzOf({ 'one.txt': '1' }, { gzip: false });
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' });

        expect(fs.readFileSync(path.join(target, 'one.txt'), 'utf8')).to.equal('1');
      });

      it('should refuse the whole archive when an entry would land outside the folder, writing nothing', async function() {
        for (const name of ['../escaped.txt', 'sub/../../escaped.txt', '/escaped.txt', 'sub\\..\\..\\escaped.txt', 'C:/escaped.txt']) {
          files['/a.tar.gz'] = tarGzOf({ 'one.txt': '1', [name]: 'x' });
          const target = path.join(tempDir, 'out');

          const error = await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' }).then(() => null, failure => failure);

          expect(error, name).to.be.an('error');
          expect(error.message).to.include('outside its folder');
          expect(fs.readdirSync(tempDir), name).to.deep.equal([]);
        }
      });

      it('should not create links', async function() {
        files['/a.tar.gz'] = tarGzOf({ 'one.txt': '1', 'link': '', 'hard': '' }, { types: { link: '2', hard: '1' } });
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' });

        expect(fs.readdirSync(target)).to.deep.equal(['one.txt']);
      });

      it('should fail on a damaged or cut-off archive, leaving nothing behind', async function() {
        const good = tarGzOf({ 'one.txt': '1'.repeat(2000) }, { gzip: false });
        const badChecksum = Buffer.from(good);
        badChecksum[1024 + 5] ^= 1;
        const archives = {
          'not gzip or tar': Buffer.from('<html>not an archive</html>'),
          'bad gzip': Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('junk')]),
          'cut off': good.subarray(0, 1024 + 512 + 100),
          'bad checksum': badChecksum
        };
        for (const [label, archive] of Object.entries(archives)) {
          files['/a.tar.gz'] = archive;
          const target = path.join(tempDir, 'out');

          const error = await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' }).then(() => null, failure => failure);

          expect(error, label).to.be.an('error');
          expect(fs.readdirSync(tempDir), label).to.deep.equal([]);
        }
      });

      // The review of 11959b6: a stream that stops on a block boundary, with
      // no zero block, is cut off, not complete
      it('should refuse an archive with no end, or with data after its end', async function() {
        const archives = {
          'no end (stops on a block boundary)': tarGzOf({ 'one.txt': '1', 'two.txt': '2' }, { gzip: false, end: 0 }),
          'no end, gzip': tarGzOf({ 'one.txt': '1', 'two.txt': '2' }, { end: 0 }),
          'data after the end': Buffer.concat([tarGzOf({ 'one.txt': '1' }, { gzip: false, end: 512 }), tarGzOf({ 'two.txt': '2' }, { gzip: false })])
        };
        for (const [label, archive] of Object.entries(archives)) {
          files['/a.tar.gz'] = archive;
          const target = path.join(tempDir, 'out');

          const error = await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' }).then(() => null, failure => failure);

          expect(error, label).to.be.an('error');
          expect(fs.readdirSync(tempDir), label).to.deep.equal([]);
        }
        // One zero block, then zeros to the end: taken (a writer not checked
        // may write only one)
        files['/a.tar.gz'] = tarGzOf({ 'one.txt': '1' }, { end: 512 });
        const target = path.join(tempDir, 'out');
        await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' });
        expect(fs.readdirSync(target)).to.deep.equal(['one.txt']);
      });

      it('should take a file entry whose name ends in "/" for a folder (old tar)', async function() {
        files['/a.tar.gz'] = tarGzOf({ 'old/': '', 'old/one.txt': '1' }, { types: { 'old/': '0' } });
        const target = path.join(tempDir, 'out');

        await downloadAndExtract([`${baseUrl}/a.tar.gz`], target, { format: 'tar.gz' });

        expect(fs.statSync(path.join(target, 'old')).isDirectory()).to.be.true;
        expect(fs.readFileSync(path.join(target, 'old', 'one.txt'), 'utf8')).to.equal('1');
      });

      it('should refuse an archive larger than an extension can be, before it fills the memory or the disk', async function() {
        const { extractTarGz } = _internal;
        const out = path.join(tempDir, 'caps');
        fs.mkdirSync(out);
        const refused = (archive, limits) => {
          try {
            extractTarGz(archive, out, limits);
            return null;
          } catch (error) {
            return error.message;
          }
        };
        // By default: 128 MiB unpacked (here a gzip of about 130 KB)
        const bomb = require('zlib').gzipSync(Buffer.alloc(129 * 1024 * 1024));
        expect(bomb.length).to.be.below(1024 * 1024);
        expect(refused(bomb)).to.equal('the archive is larger than an extension can be');
        // Each cap, small here
        const archive = tarGzOf({ 'one.txt': '1', 'two.txt': '2', 'three.txt': '3' });
        expect(refused(archive, { maxPacked: archive.length - 1 })).to.equal('the archive is larger than an extension can be');
        expect(refused(archive, { maxUnpacked: 4096 })).to.equal('the archive is larger than an extension can be');
        expect(refused(tarGzOf({ 'one.txt': '1' }, { gzip: false }), { maxUnpacked: 1024 })).to.equal('the archive is larger than an extension can be');
        // Every header counts, the records that only describe the next entry
        // too (here the global one: four headers for three files)
        expect(refused(archive, { maxEntries: 3 })).to.equal('the archive is larger than an extension can be');
        expect(refused(archive, { maxEntries: 4 })).to.equal(null);
      });
    });

    it('should run the prepare step before the folder appears, and abort if it fails', async function() {
      files['/a.zip'] = zipOf({ 'one.txt': '1' });
      const target = path.join(tempDir, 'out');
      const seen = [];

      await downloadAndExtract([`${baseUrl}/a.zip`], target, {
        prepare: (root, finalDir) => seen.push([fs.existsSync(path.join(root, 'one.txt')), fs.existsSync(finalDir), finalDir])
      });
      expect(seen).to.deep.equal([[true, false, target]]);

      const other = path.join(tempDir, 'other');
      const error = await downloadAndExtract([`${baseUrl}/a.zip`], other, {
        prepare: () => {
          throw new Error('prepare failed');
        }
      }).then(() => null, failure => failure);
      expect(error.message).to.equal('prepare failed');
      expect(fs.existsSync(other)).to.be.false;
    });
  });

  describe('Configuring the downloaded PHP', function() {
    const { configurePhpIni } = _internal;

    function configure(finalDir) {
      const source = path.join(tempDir, 'php');
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, 'php.ini-development'), PHP_INI_DEVELOPMENT);
      configurePhpIni(source, finalDir);
      return fs.readFileSync(path.join(source, 'php.ini'), 'utf8');
    }

    it('should enable exactly the extensions MediaWiki needs', function() {
      const ini = configure(path.join(tempDir, 'final'));

      for (const extension of ['mysqli', 'intl', 'mbstring', 'fileinfo', 'openssl', 'gd']) {
        expect(ini, extension).to.match(new RegExp(`^extension=${extension}$`, 'm'));
      }
      for (const extension of ['bz2', 'curl', 'gettext', 'pdo_mysql', 'sodium']) {
        expect(ini, extension).to.match(new RegExp(`^;extension=${extension}$`, 'm'));
      }
      // A commented line with a trailing remark is not one of ours and stays as is
      expect(ini).to.include(';extension=exif      ; Must be after mbstring');
    });

    it('should load OPcache', function() {
      const ini = configure(path.join(tempDir, 'final'));

      expect(ini).to.match(/^zend_extension=opcache$/m);
      expect(ini).to.not.include(';zend_extension=opcache');
    });

    it('should point extension_dir at the folder PHP will finally run from', function() {
      const finalDir = path.join(tempDir, 'final dir');
      const ini = configure(finalDir);

      expect(ini).to.include(`extension_dir = "${path.join(finalDir, 'ext')}"`);
      // The Unix example line above it is left alone
      expect(ini).to.include(';extension_dir = "./"');
      expect(ini.match(/^extension_dir/gm)).to.have.lengthOf(1);
    });

    it('should leave the rest of the file untouched', function() {
      const ini = configure(path.join(tempDir, 'final'));

      expect(ini).to.include('memory_limit = 128M');
      expect(ini).to.include(';date.timezone =');
      expect(ini.split('\n')).to.have.lengthOf(PHP_INI_DEVELOPMENT.toString().split('\n').length);
    });

    it('should handle the Windows line endings of the real file', function() {
      const source = path.join(tempDir, 'php-crlf');
      const finalDir = path.join(tempDir, 'final');
      const original = PHP_INI_DEVELOPMENT.toString().replace(/\n/g, '\r\n');
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, 'php.ini-development'), original);

      configurePhpIni(source, finalDir);
      const ini = fs.readFileSync(path.join(source, 'php.ini'), 'utf8');

      expect(ini).to.include('\r\nextension=mysqli\r\n');
      expect(ini).to.include('\r\nextension=gd\r\n');
      expect(ini).to.include(`\r\nextension_dir = "${path.join(finalDir, 'ext')}"\r\n`);
      // Every line still ends the same way and none was swallowed
      expect(ini.split('\r\n')).to.have.lengthOf(original.split('\r\n').length);
      expect(ini.replace(/\r\n/g, '')).to.not.include('\n');
    });

    it('should not treat special characters in the path as replacement patterns', function() {
      const finalDir = path.join(tempDir, "we$&ird $1 dir");
      expect(configure(finalDir)).to.include(`extension_dir = "${path.join(finalDir, 'ext')}"`);
    });

    it('should enable OPcache in a php.ini generated by an earlier version, once', function() {
      const { enableOpcacheInPhpIni } = _internal;
      const ini = path.join(tempDir, 'old-php.ini');
      const old = PHP_INI_DEVELOPMENT.toString().replace(/\n/g, '\r\n');
      fs.writeFileSync(ini, old);

      enableOpcacheInPhpIni({ source: 'bundled', ini });
      const upgraded = fs.readFileSync(ini, 'utf8');
      expect(upgraded).to.equal(old.replace(';zend_extension=opcache', 'zend_extension=opcache'));

      const before = fs.statSync(ini).mtimeMs;
      enableOpcacheInPhpIni({ source: 'bundled', ini });
      expect(fs.readFileSync(ini, 'utf8')).to.equal(upgraded);
      expect(fs.statSync(ini).mtimeMs).to.equal(before);
    });

    it('should leave the dev-mode stand-in php.ini and an installed PHP alone', function() {
      const { enableOpcacheInPhpIni } = _internal;
      const standIn = path.join(tempDir, 'standin-php.ini');
      fs.writeFileSync(standIn, 'extension=mysqli\nextension=gd');
      enableOpcacheInPhpIni({ source: 'bundled', ini: standIn });
      expect(fs.readFileSync(standIn, 'utf8')).to.equal('extension=mysqli\nextension=gd');

      const commented = path.join(tempDir, 'system-php.ini');
      fs.writeFileSync(commented, ';zend_extension=opcache\n');
      enableOpcacheInPhpIni({ source: 'system', ini: null });
      enableOpcacheInPhpIni({ source: 'system', ini: commented });
      expect(fs.readFileSync(commented, 'utf8')).to.equal(';zend_extension=opcache\n');
    });

    it('should fail when the archive has no php.ini-development', function() {
      const source = path.join(tempDir, 'empty');
      fs.mkdirSync(source);
      expect(() => configurePhpIni(source, source)).to.throw();
      expect(fs.existsSync(path.join(source, 'php.ini'))).to.be.false;
    });
  });

  // The whole first step on a computer with nothing installed. Automatic
  // downloads exist for Windows only, so the platform is reported as win32
  // while downloadServers() runs.
  //
  // Files unpacked from a zip are not executable here, so the one program the
  // step has to run (the tool that creates the database) cannot come out of
  // an archive. Most tests therefore start with the database already created;
  // creating it is tested separately with an executable fake tool.
  describe('Downloading everything', function() {
    let platform;

    function createDatabaseFolder() {
      fs.mkdirSync(path.join(getPaths().dbDataDir, 'mysql'), { recursive: true });
    }

    function useArchives() {
      files['/php.zip'] = zipOf({
        'php.exe': 'MZ',
        'php.ini-development': PHP_INI_DEVELOPMENT,
        'ext/php_mysqli.dll': ''
      });
      files['/mariadb.zip'] = zipOf({
        'mariadb-9.9.9-winx64/bin/mariadbd.exe': 'MZ',
        'mariadb-9.9.9-winx64/bin/mariadb-install-db.exe': 'MZ',
        'mariadb-9.9.9-winx64/share/english/errmsg.sys': ''
      });
      files['/mediawiki.zip'] = zipOf({
        'mediawiki-9.9.9/index.php': '<?php',
        'mediawiki-9.9.9/maintenance/install.php': '<?php',
        'mediawiki-9.9.9/includes/Defines.php': "<?php\ndefine( 'MW_VERSION', '9.9.9' );\n"
      });
      DOWNLOADS.php.urls = [`${baseUrl}/php.zip`];
      DOWNLOADS.mariadb.urls = [`${baseUrl}/mariadb.zip`];
      DOWNLOADS.mediawiki.urls = [`${baseUrl}/mediawiki.zip`];
    }

    async function downloadAsWindows() {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        return await downloadServers();
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    }

    before(function() {
      platform = Object.getOwnPropertyDescriptor(process, 'platform');
    });

    beforeEach(function() {
      useArchives();
      createDatabaseFolder();
    });

    it('should name the app in downloads from Wikimedia\'s servers only, as they require', async function() {
      // The local test server stands in for every server; which one is told by the address
      const realFetch = globalThis.fetch;
      const seen = [];
      _internal.setUserAgent('HamichlolOffline/9.9 (desktop app)');
      require('../src/server-manager').setFetch((url, options) => {
        seen.push([new URL(url).hostname, (options.headers || {})['User-Agent'] || null]);
        return Promise.resolve(new Response('', { status: 404 }));
      });
      try {
        await _internal.downloadAndExtract(['https://releases.wikimedia.org/mediawiki/1.46/x.zip', 'https://windows.php.net/x.zip'], path.join(tempDir, 'x')).catch(() => {});
        // Where TwoColConflict comes from
        await _internal.downloadAndExtract(['https://gerrit.wikimedia.org/r/plugins/gitiles/mediawiki/extensions/TwoColConflict/+archive/refs/heads/REL9_9.tar.gz'], path.join(tempDir, 'x'), { format: 'tar.gz' }).catch(() => {});
      } finally {
        _internal.setUserAgent(null);
        require('../src/server-manager').setFetch((url, options) => realFetch(url, options));
      }
      expect(seen).to.deep.equal([
        ['releases.wikimedia.org', 'HamichlolOffline/9.9 (desktop app)'],
        ['windows.php.net', null],
        ['gerrit.wikimedia.org', 'HamichlolOffline/9.9 (desktop app)']
      ]);
    });

    it('should not ask for the release after its server refused the list of releases', async function() {
      limited.add('/mw/');
      DOWNLOADS.mediawiki.releases = `${baseUrl}/mw/`;
      DOWNLOADS.mediawiki.urls = [`${baseUrl}/mw/mediawiki-pinned.zip`];

      const error = await downloadAsWindows().catch(e => e);

      expect(error.message).to.include('מגביל כרגע הורדות');
      expect(requests.filter(url => url.startsWith('/mw/'))).to.deep.equal(['/mw/']);
    });

    it('should say when a server limits the downloads, and not ask it again at once', async function() {
      limited.add('/mediawiki.zip');
      DOWNLOADS.mediawiki.urls = [`${baseUrl}/mediawiki.zip`, `${baseUrl}/mediawiki-copy.zip`];
      files['/mediawiki-copy.zip'] = files['/mediawiki.zip'];

      const error = await downloadAsWindows().catch(e => e);

      expect(error.message).to.include('מגביל כרגע הורדות').and.to.include('HTTP 429').and.to.include('10 דקות');
      expect(requests.filter(url => url.startsWith('/mediawiki'))).to.deep.equal(['/mediawiki.zip']);
    });

    it('should download and set up all three components', async function() {
      expect(getStatus()).to.include({ downloaded: false, installed: false });

      await downloadAsWindows();

      const paths = getPaths();
      expect(fs.existsSync(paths.phpExe)).to.be.true;
      expect(fs.existsSync(path.join(paths.mariadbDir, 'bin', 'mariadbd.exe'))).to.be.true;
      expect(fs.existsSync(path.join(paths.mariadbDir, 'share', 'english', 'errmsg.sys'))).to.be.true;
      expect(fs.existsSync(path.join(paths.mediaWikiPath, 'index.php'))).to.be.true;
      expect(fs.existsSync(path.join(paths.dbDataDir, 'mysql'))).to.be.true;
      expect(requests.sort()).to.deep.equal(['/mariadb.zip', '/mediawiki.zip', '/php.zip']);

      const status = getStatus();
      expect(status).to.include({ downloaded: true, installed: false, running: false });
      expect(status.tools.php).to.include({ source: 'bundled', version: DOWNLOADS.php.version, path: paths.phpExe });
      expect(status.tools.database).to.include({ source: 'bundled', version: DOWNLOADS.mariadb.version, flavor: 'mariadb' });
      expect(status.tools.mediawiki).to.include({ source: 'installed', version: '9.9.9' });
    });

    it('should install PHP and MariaDB into folders named after their versions', async function() {
      await downloadAsWindows();

      expect(fs.readdirSync(getPaths().serverPath).sort()).to.deep.equal([
        `mariadb-${DOWNLOADS.mariadb.version}`,
        `php-${DOWNLOADS.php.version}`
      ]);
    });

    it('should write a php.ini that points at the final PHP folder', async function() {
      await downloadAsWindows();

      const { phpIni, phpDir } = getPaths();
      const ini = fs.readFileSync(phpIni, 'utf8');
      expect(ini).to.include(`extension_dir = "${path.join(phpDir, 'ext')}"`);
      expect(ini).to.match(/^extension=mysqli$/m);
    });

    it('should report "not downloaded" until the database has been created', async function() {
      fs.rmSync(getPaths().dbDataDir, { recursive: true });
      await downloadAsWindows().catch(() => {}); // the unpacked tool cannot run here

      expect(fs.existsSync(getPaths().phpExe)).to.be.true;
      expect(getStatus().downloaded).to.be.false;
    });

    it('should create the database with the install tool of the downloaded server', async function() {
      if (!CAN_RUN_FAKE_PROGRAMS) {
        this.skip();
      }
      fs.rmSync(getPaths().dbDataDir, { recursive: true });
      // MariaDB is already in place, with a tool that can be executed
      installFakeProgram(path.join(getPaths().mariadbDir, 'bin', 'mariadbd.exe'), FAKE_DB_SERVER);
      installFakeProgram(path.join(getPaths().mariadbDir, 'bin', 'mariadb-install-db.exe'), FAKE_DB_SERVER);

      await downloadAsWindows();
      expect(requests.sort()).to.deep.equal(['/mediawiki.zip', '/php.zip']);

      const args = JSON.parse(fs.readFileSync(path.join(getPaths().dbDataDir, 'init-args.json'), 'utf8'));
      // The Windows tool takes the data folder only; it was created under a
      // temporary name and moved into place once complete
      expect(args).to.have.lengthOf(1);
      expect(args[0]).to.equal(`--datadir=${getPaths().dbDataDir}.partial`);
      expect(fs.existsSync(`${getPaths().dbDataDir}.partial`)).to.be.false;
    });

    it('should not download again what is already there', async function() {
      await downloadAsWindows();
      requests.length = 0;

      await downloadAsWindows();

      expect(requests).to.deep.equal([]);
    });

    it('should continue where an interrupted download stopped', async function() {
      delete files['/mariadb.zip'];
      const error = await downloadAsWindows().then(() => null, failure => failure);
      expect(error).to.be.an('error');
      expect(getStatus().downloaded).to.be.false;
      expect(fs.existsSync(getPaths().phpExe)).to.be.true;

      useArchives();
      requests.length = 0;
      await downloadAsWindows();

      // PHP was complete and is kept; only the rest is fetched
      expect(requests.sort()).to.deep.equal(['/mariadb.zip', '/mediawiki.zip']);
      expect(getStatus().downloaded).to.be.true;
    });

    it('should download PHP again when its configuration never finished', async function() {
      await downloadAsWindows();
      fs.rmSync(getPaths().phpIni);
      requests.length = 0;

      expect(getStatus().downloaded).to.be.false;
      await downloadAsWindows();

      expect(requests).to.deep.equal(['/php.zip']);
      expect(fs.existsSync(getPaths().phpIni)).to.be.true;
    });

    it('should use the fallback URL of a component whose first URL is gone', async function() {
      DOWNLOADS.php.urls = [`${baseUrl}/releases/php.zip`, `${baseUrl}/php.zip`];

      await downloadAsWindows();

      expect(requests).to.include('/releases/php.zip').and.to.include('/php.zip');
      expect(fs.existsSync(getPaths().phpExe)).to.be.true;
    });

    it('should never replace the files of an installed wiki', async function() {
      await downloadAsWindows();
      const { mediaWikiPath, localSettings } = getPaths();
      fs.writeFileSync(localSettings, '<?php // my wiki');
      fs.rmSync(path.join(mediaWikiPath, 'index.php'));
      requests.length = 0;

      const error = await downloadAsWindows().then(() => null, failure => failure);

      expect(error).to.be.an('error');
      expect(error.message).to.include('LocalSettings.php');
      expect(requests).to.deep.equal([]);
      expect(fs.readFileSync(localSettings, 'utf8')).to.equal('<?php // my wiki');
    });

    it('should keep the database when a new server version is downloaded', async function() {
      await downloadAsWindows();
      const marker = path.join(getPaths().dbDataDir, 'mysql', 'my-table.frm');
      fs.writeFileSync(marker, 'data');
      const oldDir = getPaths().mariadbDir;

      const savedVersion = DOWNLOADS.mariadb.version;
      DOWNLOADS.mariadb.version = '99.0.0';
      try {
        expect(getStatus().downloaded).to.be.false;
        await downloadAsWindows();

        expect(getPaths().mariadbDir).to.not.equal(oldDir);
        expect(fs.existsSync(path.join(getPaths().mariadbDir, 'bin', 'mariadbd.exe'))).to.be.true;
        expect(fs.existsSync(oldDir)).to.be.true;
        expect(fs.readFileSync(marker, 'utf8')).to.equal('data');
        expect(getStatus().downloaded).to.be.true;
      } finally {
        DOWNLOADS.mariadb.version = savedVersion;
      }
    });

    // The newest release of the MediaWiki branch, from the listing of releases.wikimedia.org
    describe('The TwoColConflict extension, downloaded next to MediaWiki', function() {
      let savedExtensionUrls;
      const extensionDir = () => path.join(getPaths().mediaWikiPath, 'extensions', 'TwoColConflict');
      const stamp = () => JSON.parse(fs.readFileSync(path.join(extensionDir(), _internal.EXTENSION_STAMP_FILE), 'utf8'));
      // As Gerrit's branch archive (gitiles): a .tar.gz with the files at its root
      const extensionArchive = ({ name = 'TwoColConflict', requires = '>= 9.9', extra = {} } = {}) => tarGzOf({
        'extension.json': JSON.stringify({ name, requires: { MediaWiki: requires } }),
        'i18n/': '',
        'i18n/he.json': '{}',
        ...extra
      });
      const settings = () => wikiSettings.buildSettings(getPaths().mediaWikiPath);

      beforeEach(function() {
        savedExtensionUrls = EXTENSION_DOWNLOADS.TwoColConflict.urls;
        EXTENSION_DOWNLOADS.TwoColConflict.urls = branch => [`${baseUrl}/TwoColConflict/${branch}.tar.gz`];
      });

      afterEach(function() {
        EXTENSION_DOWNLOADS.TwoColConflict.urls = savedExtensionUrls;
      });

      it('should download the branch of the MediaWiki release, and the settings should enable it for everyone', async function() {
        files['/TwoColConflict/REL9_9.tar.gz'] = extensionArchive();

        await downloadAsWindows();

        expect(requests).to.include('/TwoColConflict/REL9_9.tar.gz');
        expect(fs.existsSync(path.join(extensionDir(), 'i18n', 'he.json'))).to.be.true;
        expect(stamp().branch).to.equal('REL9_9');
        expect(settings()).to.include("wfLoadExtension( 'TwoColConflict' );").and.to.include('$wgTwoColConflictBetaFeature = false;');
        expect(fs.readdirSync(path.join(getPaths().mediaWikiPath, 'extensions'))).to.deep.equal(['TwoColConflict']);
      });

      it('should leave a working download without it when it cannot be downloaded', async function() {
        await downloadAsWindows();

        expect(requests).to.include('/TwoColConflict/REL9_9.tar.gz');
        expect(getStatus()).to.include({ downloaded: true });
        expect(fs.existsSync(path.join(getPaths().mediaWikiPath, 'index.php'))).to.be.true;
        expect(fs.readdirSync(path.join(getPaths().mediaWikiPath, 'extensions'))).to.deep.equal([]);
        expect(settings()).not.to.include("wfLoadExtension( 'TwoColConflict' )").and.not.to.include('$wgTwoColConflict');
      });

      it('should refuse an archive for another branch of MediaWiki, or of another extension', async function() {
        await downloadAsWindows();
        for (const archive of [extensionArchive({ requires: '>= 10.0' }), extensionArchive({ name: 'Other' }), tarGzOf({ 'README': '', 'x/extension.json': '{}' })]) {
          files['/TwoColConflict/REL9_9.tar.gz'] = archive;
          expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'failed' });
          expect(fs.readdirSync(path.join(getPaths().mediaWikiPath, 'extensions'))).to.deep.equal([]);
        }
      });

      it('should refuse an archive with an entry outside the extension\'s folder, and write nothing there', async function() {
        await downloadAsWindows();
        files['/TwoColConflict/REL9_9.tar.gz'] = extensionArchive({ extra: { '../escaped.txt': 'x' } });

        expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'failed' });
        expect(fs.readdirSync(path.join(getPaths().mediaWikiPath, 'extensions'))).to.deep.equal([]);
        expect(fs.existsSync(path.join(getPaths().mediaWikiPath, 'extensions', 'escaped.txt'))).to.be.false;
      });

      it('should keep a folder it downloaded from GitHub before (a stamp of the same branch), without downloading it again', async function() {
        await downloadAsWindows();
        fs.mkdirSync(extensionDir(), { recursive: true });
        fs.writeFileSync(path.join(extensionDir(), 'extension.json'), JSON.stringify({ name: 'TwoColConflict', requires: { MediaWiki: '>= 9.9' } }));
        // What the stamp held then, and holds now: the branch and the time, not the source
        fs.writeFileSync(path.join(extensionDir(), _internal.EXTENSION_STAMP_FILE), JSON.stringify({ branch: 'REL9_9', downloadedAt: '2026-12-08T00:00:00.000Z' }));
        files['/TwoColConflict/REL9_9.tar.gz'] = extensionArchive();
        requests = [];

        expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'present' });
        expect(requests).to.deep.equal([]);
        expect(stamp().downloadedAt).to.equal('2026-12-08T00:00:00.000Z');
      });

      it('should get it for a wiki that is already installed, in the background, and try again a day after a failure', async function() {
        await downloadAsWindows();
        fs.writeFileSync(getPaths().localSettings, '<?php\n');
        requests = [];

        // It failed with the download of MediaWiki: not asked again at every start
        expect(await updateDownloadedExtensions()).to.deep.equal({ TwoColConflict: 'skipped' });
        expect(requests).to.deep.equal([]);

        files['/TwoColConflict/REL9_9.tar.gz'] = extensionArchive();
        const tomorrow = Date.now() + 25 * 60 * 60 * 1000;
        expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath, { throttled: true, now: tomorrow }))
          .to.deep.equal({ TwoColConflict: 'downloaded' });
        expect(stamp().branch).to.equal('REL9_9');
        // There: nothing more to download
        expect(await updateDownloadedExtensions()).to.deep.equal({ TwoColConflict: 'present' });
        expect(requests).to.deep.equal(['/TwoColConflict/REL9_9.tar.gz']);
      });

      it('should take it from the old tree when that one is of the same branch', async function() {
        files['/TwoColConflict/REL9_9.tar.gz'] = extensionArchive();
        await downloadAsWindows();
        const newTree = path.join(tempDir, 'new-tree');
        fs.mkdirSync(path.join(newTree, 'includes'), { recursive: true });
        fs.copyFileSync(path.join(getPaths().mediaWikiPath, 'includes', 'Defines.php'), path.join(newTree, 'includes', 'Defines.php'));
        requests = [];

        expect(await _internal.ensureDownloadedExtensions(newTree, { from: getPaths().mediaWikiPath })).to.deep.equal({ TwoColConflict: 'present' });
        expect(requests).to.deep.equal([]);
        expect(fs.existsSync(path.join(newTree, 'extensions', 'TwoColConflict', 'i18n', 'he.json'))).to.be.true;
      });

      it('should leave alone a TwoColConflict the app did not download', async function() {
        await downloadAsWindows();
        fs.mkdirSync(extensionDir(), { recursive: true });
        fs.writeFileSync(path.join(extensionDir(), 'extension.json'), '{"name":"TwoColConflict","mine":true}');
        requests = [];

        expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'not-ours' });
        expect(requests).to.deep.equal([]);
        expect(fs.readFileSync(path.join(extensionDir(), 'extension.json'), 'utf8')).to.include('"mine":true');
      });

      // The review of 8e1103a: not read whole before the cap is checked
      it('should stop reading a download of the extension once it is larger than the cap', async function() {
        const cap = _internal.TAR_MAX_PACKED;
        await downloadAsWindows();
        // Its length declared: refused before the body is read
        endless['/declared'] = { declared: cap + 1, sent: 0, closed: false };
        expect((await _internal.downloadFile(`${baseUrl}/declared`, { maxBytes: cap }).catch(e => e)).message).to.include('larger than an extension can be');
        // Not declared: counted as it arrives, and the connection dropped
        endless['/TwoColConflict/REL9_9.tar.gz'] = { declared: null, sent: 0, closed: false };
        const { error } = console;
        console.error = () => {};
        try {
          expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'failed' });
        } finally {
          console.error = error;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
        const stream = endless['/TwoColConflict/REL9_9.tar.gz'];
        expect(stream.closed).to.be.true;
        expect(stream.sent).to.be.below(cap + 16 * 1024 * 1024);
        expect(fs.readdirSync(path.join(getPaths().mediaWikiPath, 'extensions'))).to.deep.equal([]);
        // The large downloads have no cap
        files['/big.zip'] = Buffer.alloc(cap + 1024);
        expect((await _internal.downloadFile(`${baseUrl}/big.zip`)).length).to.equal(cap + 1024);
      });

      it('should not download it while the window\'s tests run (HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS)', async function() {
        files['/TwoColConflict/REL9_9.tar.gz'] = extensionArchive();
        await downloadAsWindows();
        fs.rmSync(extensionDir(), { recursive: true, force: true });
        requests = [];
        const restore = setEnv({ HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS: '1' });
        try {
          expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'skipped' });
        } finally {
          restore();
        }
        expect(requests).to.deep.equal([]);
        // Any other value is not the switch
        const other = setEnv({ HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS: 'true' });
        try {
          expect(await _internal.ensureDownloadedExtensions(getPaths().mediaWikiPath)).to.deep.equal({ TwoColConflict: 'downloaded' });
        } finally {
          other();
        }
      });

      it('should read the MediaWiki versions extension.json asks for', function() {
        const { meetsRequirement } = _internal;
        expect(meetsRequirement('1.46.2', '>= 1.46')).to.be.true;
        expect(meetsRequirement('1.46.2', '>= 1.46.0 < 1.47')).to.be.true;
        expect(meetsRequirement('1.46.2', '>= 1.47')).to.be.false;
        expect(meetsRequirement('1.46.2', '^1.46')).to.be.false;
        expect(meetsRequirement('1.46.2', undefined)).to.be.false;
      });
    });

    describe('The newest MediaWiki release', function() {
      const { MEDIAWIKI_BRANCH } = require('../src/versions');
      const pinned = () => DOWNLOADS.mediawiki.version;
      const newer = () => `${MEDIAWIKI_BRANCH}.99`;
      const releaseZip = version => zipOf({
        [`mediawiki-${version}/index.php`]: '<?php',
        [`mediawiki-${version}/maintenance/install.php`]: '<?php',
        [`mediawiki-${version}/includes/Defines.php`]: `<?php\ndefine( 'MW_VERSION', '${version}' );\n`
      });

      // A listing like the site's, with the files it holds besides the releases
      function publish(versions) {
        const names = versions.flatMap(version => [
          `mediawiki-${version}.zip`, `mediawiki-${version}.zip.sig`, `mediawiki-${version}.tar.gz`,
          `mediawiki-core-${version}.zip`, `mediawiki-${version}.patch.zip`
        ]);
        names.push(`mediawiki-${MEDIAWIKI_BRANCH}.100-rc.0.zip`, 'mediawiki-9.99.0.zip');
        files['/mw/'] = Buffer.from(`<html><body><a href="/mediawiki/">Parent</a>${names.map(name => `<a href="${name}">${name}</a>`).join('\n')}</body></html>`);
        for (const version of versions) {
          files[`/mw/mediawiki-${version}.zip`] = releaseZip(version);
        }
        DOWNLOADS.mediawiki.releases = `${baseUrl}/mw/`;
      }

      it('should find the newest release of the branch, and nothing else, in the listing', function() {
        const html = `<a href="mediawiki-${MEDIAWIKI_BRANCH}.3.zip"></a><a href="mediawiki-${MEDIAWIKI_BRANCH}.12.zip"></a>` +
          `<a href="mediawiki-core-${MEDIAWIKI_BRANCH}.20.zip"></a><a href="mediawiki-${MEDIAWIKI_BRANCH}.30.patch.zip"></a>` +
          `<a href="mediawiki-${MEDIAWIKI_BRANCH}.40-rc.0.zip"></a><a href="mediawiki-9.99.1.zip"></a>`;
        expect(_internal.newestMediaWikiInListing(html)).to.equal(`${MEDIAWIKI_BRANCH}.12`);
        expect(_internal.newestMediaWikiInListing('<html></html>')).to.be.null;
      });

      it('should download the newest release of the branch, and name it in the status', async function() {
        publish([pinned(), newer()]);

        await downloadAsWindows();

        expect(requests).to.include('/mw/').and.to.include(`/mw/mediawiki-${newer()}.zip`);
        expect(requests).to.not.include('/mediawiki.zip');
        expect(getStatus().tools.mediawiki).to.include({ source: 'installed', version: newer() });
        expect(getStatus().versions.mediawiki).to.equal(newer());
      });

      it('should fall back to the pinned release when the newest cannot be downloaded', async function() {
        publish([newer()]);
        delete files[`/mw/mediawiki-${newer()}.zip`];

        await downloadAsWindows();

        expect(requests).to.include(`/mw/mediawiki-${newer()}.zip`).and.to.include('/mediawiki.zip');
        expect(getStatus().tools.mediawiki).to.include({ source: 'installed', version: '9.9.9' });
      });

      it('should download the pinned release when the list cannot be read, or offers nothing newer', async function() {
        DOWNLOADS.mediawiki.releases = `${baseUrl}/mw/`;
        await downloadAsWindows();
        expect(requests).to.include('/mw/').and.to.include('/mediawiki.zip');
        expect(getStatus().versions.mediawiki).to.equal(pinned());

        expect(await _internal.latestMediaWikiRelease()).to.be.null;
        publish(['1.0.1']);
        expect(await _internal.latestMediaWikiRelease()).to.be.null;
      });

      it('should name the pinned release until the list was read', async function() {
        expect(getStatus().versions.mediawiki).to.equal(pinned());
        publish([newer()]);
        expect(await _internal.latestMediaWikiRelease()).to.deep.equal({ version: newer(), url: `${baseUrl}/mw/mediawiki-${newer()}.zip` });
        expect(getStatus().versions.mediawiki).to.equal(newer());
        // A remembered release of another branch (the app moved on) is not used
        fs.writeFileSync(path.join(tempDir, 'mediawiki-release.json'), JSON.stringify({ version: '1.0.5' }));
        expect(getStatus().versions.mediawiki).to.equal(pinned());
      });
    });

    // The newest release of the PHP branch, from the list windows.php.net publishes
    describe('The newest PHP release', function() {
      const pinned = () => DOWNLOADS.php.version;
      const newer = () => `${pinned().split('.').slice(0, 2).join('.')}.99`;
      const zipName = version => `php-${version}-Win32-vs16-x64.zip`;
      const sha256 = buffer => require('crypto').createHash('sha256').update(buffer).digest('hex');

      function publish(version, { file = zipName(version), hash } = {}) {
        files[`/${zipName(version)}`] = files['/php.zip'];
        const branch = version.split('.').slice(0, 2).join('.');
        files['/releases.json'] = Buffer.from(JSON.stringify({
          [branch]: {
            version,
            'nts-vs16-x64': { zip: { path: `php-${version}-nts-Win32-vs16-x64.zip`, sha256: 'f'.repeat(64) } },
            'ts-vs16-x64': { zip: { path: file, sha256: hash || sha256(files['/php.zip']) } }
          }
        }));
        DOWNLOADS.php.releases = `${baseUrl}/releases.json`;
      }

      it('should download the newest release of the branch, checked against its SHA-256', async function() {
        publish(newer());

        await downloadAsWindows();

        expect(requests).to.include('/releases.json').and.to.include(`/${zipName(newer())}`);
        expect(requests).to.not.include('/php.zip');
        expect(path.basename(getPaths().phpDir)).to.equal(`php-${newer()}`);
        expect(getStatus().tools.php).to.include({ source: 'bundled', version: newer(), path: getPaths().phpExe });
        const ini = fs.readFileSync(getPaths().phpIni, 'utf8');
        expect(ini).to.include(`extension_dir = "${path.join(getPaths().phpDir, 'ext')}"`);
      });

      it('should fall back to the pinned release when the file does not match its SHA-256', async function() {
        publish(newer(), { hash: '0'.repeat(64) });

        await downloadAsWindows();

        expect(requests).to.include(`/${zipName(newer())}`).and.to.include('/php.zip');
        expect(fs.readdirSync(getPaths().serverPath)).to.not.include(`php-${newer()}`);
        expect(path.basename(getPaths().phpDir)).to.equal(`php-${pinned()}`);
        expect(getStatus().downloaded).to.be.true;
      });

      it('should not ask for the pinned release after the server limited the list', async function() {
        DOWNLOADS.php.releases = `${baseUrl}/releases.json`;
        limited.add('/releases.json');
        // The pinned release on the same server as the list
        DOWNLOADS.php.urls = [`${baseUrl}/php.zip`];

        const error = await downloadAsWindows().catch(e => e);

        expect(error.message).to.include('מגביל כרגע הורדות');
        expect(requests).to.not.include('/php.zip');
      });

      it('should fall back to the pinned release when the list cannot be read', async function() {
        DOWNLOADS.php.releases = `${baseUrl}/releases.json`;

        await downloadAsWindows();

        expect(requests).to.include('/releases.json').and.to.include('/php.zip');
        expect(path.basename(getPaths().phpDir)).to.equal(`php-${pinned()}`);
      });

      it('should use nothing from a list that does not look as expected', async function() {
        const cases = {
          'a version that is not a release number': list => { Object.values(list)[0].version = `${newer()}/../../x`; },
          'a file in another folder': list => { Object.values(list)[0]['ts-vs16-x64'].zip.path = `../${zipName(newer())}`; },
          'the file of another version': list => { Object.values(list)[0]['ts-vs16-x64'].zip.path = zipName('9.9.9'); },
          'no checksum': list => { delete Object.values(list)[0]['ts-vs16-x64'].zip.sha256; }
        };
        for (const [name, change] of Object.entries(cases)) {
          publish(newer());
          const list = JSON.parse(files['/releases.json']);
          change(list);
          files['/releases.json'] = Buffer.from(JSON.stringify(list));
          removeDir(getPaths().serverPath);
          requests.length = 0;

          await downloadAsWindows();

          expect(requests, name).to.not.include(`/${zipName(newer())}`);
          expect(path.basename(getPaths().phpDir), name).to.equal(`php-${pinned()}`);
        }
      });

      it('should set aside a new release that does not run, and download the pinned one', async function() {
        publish(newer());
        const { setPhpCheck } = require('../src/server-manager')._internal;
        setPhpCheck(async dir => !dir.endsWith(`php-${newer()}`));
        try {
          await downloadAsWindows();
        } finally {
          setPhpCheck(async () => true);
        }

        expect(requests).to.include('/php.zip');
        expect(getPaths().phpVersion).to.equal(pinned());
        expect(fs.existsSync(path.join(getPaths().serverPath, `php-${newer()}.failed`))).to.be.true;
      });

      it('should keep the newest release when the pinned one does not run either', async function() {
        publish(newer());
        const { setPhpCheck } = require('../src/server-manager')._internal;
        setPhpCheck(async () => false);
        try {
          await downloadAsWindows();
        } finally {
          setPhpCheck(async () => true);
        }

        expect(getPaths().phpVersion).to.equal(newer());
        expect(fs.readdirSync(getPaths().serverPath).some(name => name.endsWith('.failed'))).to.be.false;
      });

      it('should not download the pinned release twice when it is the newest and does not run', async function() {
        publish(pinned());
        const { setPhpCheck } = require('../src/server-manager')._internal;
        setPhpCheck(async () => false);
        try {
          await downloadAsWindows();
        } finally {
          setPhpCheck(async () => true);
        }

        expect(requests.filter(request => request.includes('php'))).to.deep.equal([`/${zipName(pinned())}`]);
        expect(getPaths().phpVersion).to.equal(pinned());
      });

      it('should not download again a release that did not start here', async function() {
        publish(newer());
        fs.mkdirSync(path.join(getPaths().serverPath, `php-${newer()}.failed`), { recursive: true });

        await downloadAsWindows();

        expect(requests).to.not.include(`/${zipName(newer())}`);
        expect(path.basename(getPaths().phpDir)).to.equal(`php-${pinned()}`);
      });

      it('should never download a release older than the pinned one', async function() {
        const older = `${pinned().split('.').slice(0, 2).join('.')}.0`;
        publish(older);

        await downloadAsWindows();

        expect(requests).to.not.include(`/${zipName(older)}`);
        expect(path.basename(getPaths().phpDir)).to.equal(`php-${pinned()}`);
      });

      it('should run the newest complete PHP folder of the branch', function() {
        const [major, minor, patch] = pinned().split('.').map(Number);
        const release = offset => `${major}.${minor}.${patch + offset}`;
        const make = (name, complete = true) => {
          const dir = path.join(getPaths().serverPath, name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'php.exe'), 'MZ');
          if (complete) {
            fs.writeFileSync(path.join(dir, 'php.ini'), '');
          }
        };
        make(`php-${pinned()}`);
        make(`php-${release(9)}`);
        // Higher numbers, as text and as versions, that must not be picked:
        // unpacking not finished, a partial download, another branch
        make(`php-${release(10)}`, false);
        make(`php-${release(11)}.partial`);
        make(`php-${major}.${minor + 1}.0`);

        expect(getPaths().phpVersion).to.equal(release(9));
        expect(getStatus().tools.php.version).to.equal(release(9));
      });

      it('should keep running a release older than the pinned one, so nothing has to be downloaded first', function() {
        const [major, minor] = pinned().split('.');
        const older = `${major}.${minor}.0`;
        const dir = path.join(getPaths().serverPath, `php-${older}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'php.exe'), 'MZ');
        fs.writeFileSync(path.join(dir, 'php.ini'), '');

        expect(getPaths().phpVersion).to.equal(older);
        expect(getStatus().tools.php).to.include({ source: 'bundled', version: older });
      });
    });

    // A PHP the app downloaded is brought up to the newest release of the
    // branch after the servers start; the new release runs from the next start
    describe('Updating the downloaded PHP', function() {
      const { recoverFromFailedPhp, removeOlderPhp } = _internal;
      const DAY = 24 * 60 * 60 * 1000;
      // Stands in for running php.exe -v: every release runs but the broken ones
      const runsUnless = (...broken) => async dir => !broken.some(version => dir.endsWith(`php-${version}`));
      const pinned = () => DOWNLOADS.php.version;
      const newer = () => `${pinned().split('.').slice(0, 2).join('.')}.99`;
      const zipName = version => `php-${version}-Win32-vs16-x64.zip`;

      function publish(version, hash) {
        files[`/${zipName(version)}`] = files['/php.zip'];
        const sha256 = hash || require('crypto').createHash('sha256').update(files['/php.zip']).digest('hex');
        files['/releases.json'] = Buffer.from(JSON.stringify({
          [version.split('.').slice(0, 2).join('.')]: { version, 'ts-vs16-x64': { zip: { path: zipName(version), sha256 } } }
        }));
        DOWNLOADS.php.releases = `${baseUrl}/releases.json`;
      }

      async function updateAsWindows(options) {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          return await require('../src/server-manager').updatePhp(options);
        } finally {
          Object.defineProperty(process, 'platform', platform);
        }
      }

      beforeEach(async function() {
        // The pinned release is installed, from before the list was used
        await downloadAsWindows();
        requests.length = 0;
      });

      it('should download a newer release next to the one in use', async function() {
        publish(newer());

        expect(await updateAsWindows()).to.equal(newer());

        expect(requests).to.deep.equal(['/releases.json', `/${zipName(newer())}`]);
        expect(fs.readdirSync(getPaths().serverPath)).to.include(`php-${pinned()}`).and.to.include(`php-${newer()}`);
        expect(getPaths().phpVersion).to.equal(newer());
        expect(getStatus().downloaded).to.be.true;
      });

      it('should look at most once a day', async function() {
        publish(pinned());
        const now = Date.now();

        expect(await updateAsWindows({ now })).to.be.null;
        expect(await updateAsWindows({ now: now + DAY - 1 })).to.be.null;
        expect(requests).to.deep.equal(['/releases.json']);

        publish(newer());
        expect(await updateAsWindows({ now: now + DAY })).to.equal(newer());
      });

      it('should keep the PHP in use when the list or the file cannot be used', async function() {
        const now = Date.now();
        DOWNLOADS.php.releases = `${baseUrl}/releases.json`;
        expect(await updateAsWindows({ now })).to.be.null;

        publish(newer(), '0'.repeat(64));
        expect(await updateAsWindows({ now: now + DAY })).to.be.null;
        // The file was downloaded and rejected, not skipped
        expect(requests).to.include(`/${zipName(newer())}`);

        expect(getPaths().phpVersion).to.equal(pinned());
        expect(fs.readdirSync(getPaths().serverPath).filter(name => name.startsWith('php-'))).to.deep.equal([`php-${pinned()}`]);
        expect(getStatus().downloaded).to.be.true;
      });

      it('should not try again before a day has passed when the list cannot be read', async function() {
        // E.g. a computer without internet
        DOWNLOADS.php.releases = `${baseUrl}/releases.json`;
        const now = Date.now();
        expect(await updateAsWindows({ now })).to.be.null;
        expect(await updateAsWindows({ now: now + DAY - 1 })).to.be.null;
        expect(requests).to.deep.equal(['/releases.json']);

        publish(newer());
        expect(await updateAsWindows({ now: now + DAY })).to.equal(newer());
      });

      it('should keep the release in use when the new one does not run', async function() {
        publish(newer());
        const { setPhpCheck } = _internal;
        setPhpCheck(async dir => !dir.endsWith(`php-${newer()}`));
        try {
          expect(await updateAsWindows()).to.be.null;
        } finally {
          setPhpCheck(async () => true);
        }

        expect(getPaths().phpVersion).to.equal(pinned());
        expect(fs.existsSync(path.join(getPaths().serverPath, `php-${newer()}.failed`))).to.be.true;
      });

      it('should never update to a release older than the pinned one', async function() {
        // An install on an older release, and a list that lags behind the pin
        const [major, minor, patch] = pinned().split('.').map(Number);
        const installed = `${major}.${minor}.${patch - 2}`;
        const lagging = `${major}.${minor}.${patch - 1}`;
        fs.renameSync(getPaths().phpDir, path.join(getPaths().serverPath, `php-${installed}`));
        publish(lagging);

        expect(await updateAsWindows()).to.be.null;

        expect(requests).to.deep.equal(['/releases.json']);
        expect(getPaths().phpVersion).to.equal(installed);
      });

      it('should leave a PHP the app did not download alone', async function() {
        publish(newer());
        fs.rmSync(getPaths().phpDir, { recursive: true });

        expect(await updateAsWindows()).to.be.null;
        expect(requests).to.deep.equal([]);
      });

      it('should go back to the previous release when the new one does not start', async function() {
        publish(newer());
        await updateAsWindows();

        expect(await recoverFromFailedPhp(newer(), new Error('crashed'), runsUnless(newer()))).to.be.true;

        expect(getPaths().phpVersion).to.equal(pinned());
        expect(fs.existsSync(path.join(getPaths().serverPath, `php-${newer()}.failed`))).to.be.true;
        // Never downloaded again
        requests.length = 0;
        expect(await updateAsWindows({ now: Date.now() + 2 * DAY })).to.be.null;
        expect(requests).to.deep.equal(['/releases.json']);
        // The pinned release, when it is the only one, is never set aside
        expect(await recoverFromFailedPhp(pinned(), new Error('crashed'), runsUnless(pinned()))).to.be.false;
        expect(getPaths().phpVersion).to.equal(pinned());
      });

      it('should change nothing when the release itself runs, or no other release does', async function() {
        publish(newer());
        await updateAsWindows();
        const before = fs.readdirSync(getPaths().serverPath).sort();

        // A start that failed for another reason (a taken port, say)
        expect(await recoverFromFailedPhp(newer(), new Error('port taken'), runsUnless())).to.be.false;
        // Neither release runs: nothing to gain from switching
        expect(await recoverFromFailedPhp(newer(), new Error('crashed'), runsUnless(newer(), pinned()))).to.be.false;

        expect(fs.readdirSync(getPaths().serverPath).sort()).to.deep.equal(before);
        expect(getPaths().phpVersion).to.equal(newer());
      });

      it('should keep the only release when the pinned one cannot be downloaded', async function() {
        publish(newer());
        await updateAsWindows();
        fs.rmSync(path.join(getPaths().serverPath, `php-${pinned()}`), { recursive: true });
        delete files['/php.zip'];

        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          expect(await recoverFromFailedPhp(newer(), new Error('crashed'), runsUnless(newer()))).to.be.false;
        } finally {
          Object.defineProperty(process, 'platform', platform);
        }

        expect(getPaths().phpVersion).to.equal(newer());
        expect(fs.existsSync(path.join(getPaths().serverPath, `php-${newer()}.failed`))).to.be.false;
      });

      it('should download the pinned release when the only one does not start', async function() {
        publish(newer());
        await updateAsWindows();
        fs.rmSync(path.join(getPaths().serverPath, `php-${pinned()}`), { recursive: true });
        expect(getPaths().phpVersion).to.equal(newer());
        requests.length = 0;

        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          expect(await recoverFromFailedPhp(newer(), new Error('crashed'), runsUnless(newer()))).to.be.true;
        } finally {
          Object.defineProperty(process, 'platform', platform);
        }

        expect(requests).to.deep.equal(['/php.zip']);
        expect(getPaths().phpVersion).to.equal(pinned());
        expect(fs.existsSync(path.join(getPaths().serverPath, `php-${newer()}.failed`))).to.be.true;
      });

      it('should remove the older releases once the newer one runs', async function() {
        publish(newer());
        await updateAsWindows();
        // Left by an app that pinned an older release
        const [major, minor] = pinned().split('.');
        fs.mkdirSync(path.join(getPaths().serverPath, `php-${major}.${minor}.0`));
        fs.writeFileSync(path.join(getPaths().serverPath, `php-${major}.${minor}.0`, 'php.exe'), 'MZ');
        fs.writeFileSync(path.join(getPaths().serverPath, `php-${major}.${minor}.0`, 'php.ini'), '');

        await removeOlderPhp(newer());

        expect(fs.readdirSync(getPaths().serverPath).filter(name => name.startsWith('php-'))).to.deep.equal([`php-${newer()}`]);
      });
    });

    it('should refuse to download server programs on other systems', async function() {
      if (process.platform === 'win32') {
        this.skip();
      }
      const error = await downloadServers().then(() => null, failure => failure);

      expect(error).to.be.an('error');
      expect(error.message).to.include('Windows');
      expect(requests).to.deep.equal([]);
      expect(getStatus().canDownloadServers).to.be.false;
    });
  });
});
