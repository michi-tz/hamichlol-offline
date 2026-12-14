// Shared helpers for the test suites.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

// The unit tests never download an extension from the real address; the tests
// of those downloads set their own (see EXTENSION_DOWNLOADS in versions.js)
for (const download of Object.values(require('../src/versions').EXTENSION_DOWNLOADS)) {
  download.urls = () => [];
}

const FIXTURES = path.join(__dirname, 'fixtures');
const FAKE_PHP = path.join(FIXTURES, 'fake-php.js');
const FAKE_DB_SERVER = path.join(FIXTURES, 'fake-db-server.js');

// The fake programs are Node scripts started through a shebang line, which
// only works on Unix-like systems.
const CAN_RUN_FAKE_PROGRAMS = process.platform !== 'win32';

function makeTempDir(name) {
  // realpath: on macOS the temp folder is a symlink, and the app compares paths
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `hamichlol-${name}-`)));
}

function removeDir(dir) {
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// An executable file at `file` that runs the fixture script `fixture`.
function installFakeProgram(file, fixture) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/usr/bin/env node\nrequire(${JSON.stringify(fixture)});\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return false;
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return true;
    }
    await delay(50);
  }
  return false;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readLines(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

// Listen on `port` so the app has to pick another one. Resolves with the
// server, or null if the port is already taken by something else.
function occupyPort(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise(resolve => (server ? server.close(() => resolve()) : resolve()));
}

// Set environment variables for a test and get a function that restores them.
function setEnv(values) {
  const saved = {};
  for (const [name, value] of Object.entries(values)) {
    saved[name] = process.env[name];
    if (value === undefined || value === null) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
}

// Skip a system test whose software is missing, unless the run requires it
// (HAMICHLOL_SYSTEM_TESTS_REQUIRED, set by CI): then the missing software is
// a failure, so the suite cannot pass by silently testing nothing.
function skipUnlessRequired(context, reason) {
  if (/^(1|true|yes|on)$/i.test(process.env.HAMICHLOL_SYSTEM_TESTS_REQUIRED || '')) {
    throw new Error(`Required by HAMICHLOL_SYSTEM_TESTS_REQUIRED but ${reason}`);
  }
  console.log(`    Skipped: ${reason}`);
  context.skip();
}

const VALID_CONFIG = {
  dbName: 'test_wiki',
  dbUser: 'test_user',
  dbPassword: 'test_password',
  wikiName: 'Test Wiki',
  adminUser: 'admin',
  adminPassword: 'admin-password-123'
};

// No test reaches the internet: the app's own downloads may only go to the
// local test servers (127.0.0.1). Anything else fails at once, as offline;
// and the lists of PHP and MediaWiki releases are only read where a test points
// them at one.
require('../src/versions').DOWNLOADS.php.releases = null;
require('../src/versions').DOWNLOADS.mediawiki.releases = null;
// The PHP folders the tests download hold no real program: take them as running
require('../src/server-manager')._internal.setPhpCheck(async () => true);
require('../src/server-manager').setFetch((url, options) => {
  if (!/^http:\/\/127\.0\.0\.1[:/]/.test(String(url))) {
    return Promise.reject(new Error(`Tests do not download from the internet: ${url}`));
  }
  return fetch(url, options);
});

// A .tar.gz archive of `entries` (name -> content; a name ending in "/" is a
// folder), shaped like the branch archives of Wikimedia's Gerrit (gitiles):
// ustar headers, a global pax header first, names as given (so at the root
// when they have no folder). A name longer than 100 bytes gets a pax "path"
// record. `types`: name -> tar type flag, for entries of other kinds (links).
// `end`: the zero bytes after the last entry (two blocks).
function tarGzOf(entries, { types = {}, gzip = true, end = 1024 } = {}) {
  const blocks = [];
  const header = (name, size, type) => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0, 'utf8');
    block.write(type === '5' ? '0000755\0' : '0000644\0', 100, 'ascii');
    block.write('0000000\0', 108, 'ascii');
    block.write('0000000\0', 116, 'ascii');
    block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    block.write('00000000000\0', 136, 'ascii');
    block.write('        ', 148, 'ascii');
    block.write(type, 156, 'ascii');
    block.write('ustar\0', 257, 'ascii');
    block.write('00', 263, 'ascii');
    let sum = 0;
    for (const byte of block) {
      sum += byte;
    }
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    return block;
  };
  const add = (name, content, type) => {
    blocks.push(header(name, content.length, type), content);
    const padding = (512 - (content.length % 512)) % 512;
    blocks.push(Buffer.alloc(padding));
  };
  const paxRecord = (key, value) => {
    const body = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(body) + 1;
    while (String(length).length + Buffer.byteLength(body) !== length) {
      length = String(length).length + Buffer.byteLength(body);
    }
    return Buffer.from(`${length}${body}`);
  };
  add('pax_global_header', paxRecord('comment', '0123456789abcdef0123456789abcdef01234567'), 'g');
  for (const [name, content] of Object.entries(entries)) {
    if (Buffer.byteLength(name) > 100) {
      add('PaxHeader', paxRecord('path', name), 'x');
    }
    const type = types[name] || (name.endsWith('/') ? '5' : '0');
    add(name, type === '0' ? Buffer.from(content) : Buffer.alloc(0), type);
  }
  blocks.push(Buffer.alloc(end));
  const tar = Buffer.concat(blocks);
  return gzip ? require('zlib').gzipSync(tar) : tar;
}

module.exports = {
  FAKE_PHP,
  FAKE_DB_SERVER,
  CAN_RUN_FAKE_PROGRAMS,
  VALID_CONFIG,
  makeTempDir,
  removeDir,
  installFakeProgram,
  isAlive,
  delay,
  waitFor,
  readJson,
  readLines,
  occupyPort,
  closeServer,
  setEnv,
  skipUnlessRequired,
  tarGzOf
};
