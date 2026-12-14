const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const { execFile, spawn } = require('child_process');
const AdmZip = require('adm-zip');
const portfinder = require('portfinder');
const mysql = require('mysql2/promise');
const { DOWNLOADS, EXTENSION_DOWNLOADS, MEDIAWIKI_BRANCH, PHP_BRANCH, phpZipName, extensionBranch } = require('./versions');
const systemTools = require('./system-tools');
const adminValidation = require('./admin-validation');
const wikiSettings = require('./wiki-settings');

// Network settings. Everything binds to the loopback interface only.
const LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_PHP_PORT = 8080;
const DEFAULT_MYSQL_PORT = 3306;

// LocalSettings.php reads the MySQL port from this environment variable, so the
// wiki keeps working even when a different port is chosen on a later run.
const DB_PORT_ENV = 'HAMICHLOL_DB_PORT';

const SERVER_START_TIMEOUT_MS = 60000;
// How long a list of PHP or MediaWiki releases may take; without it, the
// pinned release is used
const RELEASES_TIMEOUT_MS = 15000;
const MYSQL_SHUTDOWN_TIMEOUT_MS = 15000;
const MYSQL_CONNECT_TIMEOUT_MS = 5000;
const PROCESS_KILL_TIMEOUT_MS = 5000;

// Schemas of the database server itself; (re)creating the wiki database under
// one of these names would destroy the server's own tables.
const RESERVED_DB_NAMES = ['mysql', 'information_schema', 'performance_schema', 'sys'];

const IDENTIFIER_RE = /^[A-Za-z0-9_]{1,64}$/;
// MySQL allows at most 32 characters in a user name (MariaDB allows more)
const DB_USER_RE = /^[A-Za-z0-9_]{1,32}$/;

// Content and interface language of newly installed wikis
const WIKI_LANGUAGE = 'he';

const PHP_EXTENSIONS = ['mysqli', 'intl', 'mbstring', 'fileinfo', 'openssl', 'gd'];

// Runtime tuning for the PHP web server. Without OPcache every request compiles
// MediaWiki's hundreds of files again, and without a larger realpath cache PHP
// stats each path on every include. They are passed with -d on the server's
// command line (not written to php.ini) so they also reach an installed PHP
// that keeps its own php.ini, and are harmless if OPcache is not loaded.
// opcache.validate_timestamps stays at its default so edits to LocalSettings.php
// still take effect. The extension itself is loaded by php.ini (see
// OPCACHE_EXTENSION_LINE), never with -d: an installed PHP that already loads
// it would warn about loading it twice.
const PHP_SERVER_SETTINGS = {
  'opcache.enable': '1',
  'opcache.memory_consumption': '192',
  'opcache.interned_strings_buffer': '16',
  'opcache.max_accelerated_files': '20000',
  realpath_cache_size: '4096K',
  realpath_cache_ttl: '600'
};

// The commented-out line in php.ini-development that loads OPcache. Only
// trailing blanks may follow, so line endings and neighbours are kept.
const OPCACHE_EXTENSION_LINE = /^;zend_extension=opcache[ \t]*(?=\r?$)/m;

// The InnoDB buffer pool defaults to 128MB, too little for a wiki database.
const MIN_BUFFER_POOL_MB = 128;
const MAX_BUFFER_POOL_MB = 1024;

// MariaDB renamed its executables (mysqld -> mariadbd, ...). Accept both names.
const MARIADB_BINARIES = {
  server: ['mariadbd.exe', 'mysqld.exe'],
  installDb: ['mariadb-install-db.exe', 'mysql_install_db.exe']
};

// Automatic downloads are Windows builds; elsewhere installed software is used.
function canDownloadServers() {
  return process.platform === 'win32';
}

// Unix socket paths are limited to about 100 characters.
const MAX_SOCKET_PATH_LENGTH = 100;

// Writable directory that holds the downloaded servers, MediaWiki and the
// database. The Electron main process points this at the user's data folder.
let dataPath = process.env.HAMICHLOL_DATA_DIR || path.join(__dirname, '..', 'resources');

// Server processes
let phpProcess = null;
let mysqlProcess = null;
let devServer = null;

// True while stopServers() runs, so exits it causes are not treated as crashes
let stopping = false;

// Servers that were spawned but do not accept connections yet: key -> { child, port }
const startingServers = new Map();

// Server ports (valid while the matching process is running)
let phpPort = null;
let mysqlPort = null;

// Emits 'change' when a server process exits, so the UI can follow servers that
// stop without being asked to (crash, killed from outside)
const events = new EventEmitter();

function setDataPath(dir) {
  dataPath = dir;
}

// How files are downloaded. Node's own fetch by default; the Electron main
// process replaces it with Chromium's network stack, which honours the
// computer's proxy settings and certificate store.
let fetchImpl = (url, options) => fetch(url, options);

function setFetch(implementation) {
  fetchImpl = implementation;
}

// Sent with downloads from Wikimedia's servers (MediaWiki's releases, and
// TwoColConflict from gerrit.wikimedia.org), which refused a request that
// looked automated (HTTP 429) when it carried the browser's User-Agent: their
// User-Agent policy asks a program to name itself (a name and a version, and
// a way to reach its authors). Other servers get
// the browser's, which they accepted.
let downloadUserAgent = null;
const NAMED_DOWNLOAD_HOSTS = /(^|\.)wikimedia\.org$/;

function setUserAgent(value) {
  downloadUserAgent = value;
}

function downloadOptions(url, options = {}) {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch (error) {
    // Not a URL: sent as it is
  }
  if (!downloadUserAgent || !NAMED_DOWNLOAD_HOSTS.test(host)) {
    return options;
  }
  return { ...options, headers: { ...(options.headers || {}), 'User-Agent': downloadUserAgent } };
}

// A server that refuses because of too many requests (HTTP 429). Trying its
// other addresses at once would only make it worse.
class RateLimitedError extends Error {
  constructor(url, retryAfter) {
    const host = (() => {
      try {
        return new URL(url).host;
      } catch (error) {
        return url;
      }
    })();
    const wait = Number(retryAfter) > 0 ? ` (בעוד ${Math.ceil(Number(retryAfter) / 60)} דקות לפחות)` : '';
    super(`השרת ${host} מגביל כרגע הורדות מהמחשב הזה (HTTP 429). אפשר לנסות שוב מאוחר יותר${wait}`);
    this.host = host;
  }
}

// Downloaded PHP releases that can be used: complete folders (php.exe and the
// php.ini written after unpacking) of the pinned branch, newest first. One
// older than the pinned release still runs (a computer may be offline), and is
// replaced by the next update.
const PHP_DIR_RE = /^php-(\d+\.\d+\.\d+)$/;

function usablePhpVersions(serverPath) {
  let names;
  try {
    names = fs.readdirSync(serverPath);
  } catch (error) {
    return [];
  }
  return names
    .map(name => PHP_DIR_RE.exec(name))
    .filter(Boolean)
    .map(match => match[1])
    .filter(version => version.startsWith(`${PHP_BRANCH}.`))
    .filter(version => ['php.exe', 'php.ini'].every(name => fs.existsSync(path.join(serverPath, `php-${version}`, name))))
    .sort((a, b) => systemTools.compareVersions(b, a));
}

function getPaths() {
  const serverPath = path.join(dataPath, 'server');
  // The newest downloaded release; the pinned one until there is any
  const phpVersion = usablePhpVersions(serverPath)[0] || DOWNLOADS.php.version;
  const phpDir = path.join(serverPath, `php-${phpVersion}`);
  const mariadbDir = path.join(serverPath, `mariadb-${DOWNLOADS.mariadb.version}`);
  const mediaWikiPath = path.join(dataPath, 'mediawiki');
  return {
    dataPath,
    serverPath,
    phpVersion,
    phpDir,
    phpExe: path.join(phpDir, 'php.exe'),
    phpIni: path.join(phpDir, 'php.ini'),
    mariadbDir,
    // Kept outside the versioned MariaDB folder so upgrades keep the data
    dbDataDir: path.join(dataPath, 'database'),
    mediaWikiPath,
    localSettings: path.join(mediaWikiPath, 'LocalSettings.php'),
    runStateFile: path.join(dataPath, 'run-state.json'),
    // Used while an installed wiki is upgraded (see upgradeMediaWiki)
    mediaWikiNew: `${mediaWikiPath}.upgrade-new`,
    mediaWikiOld: `${mediaWikiPath}.upgrade-old`,
    dbBackup: path.join(dataPath, 'database.upgrade-backup'),
    upgradeJournal: path.join(dataPath, 'mediawiki-upgrade.json'),
    // Used while the schema update for new app settings runs (see syncWikiSettings)
    settingsDbBackup: path.join(dataPath, 'database.settings-backup'),
    settingsJournal: path.join(dataPath, 'wiki-settings-update.json')
  };
}

// Path of a downloaded MariaDB executable, preferring whichever name exists on disk.
function mariadbBinary(kind) {
  const binDir = path.join(getPaths().mariadbDir, 'bin');
  const candidates = MARIADB_BINARIES[kind].map(name => path.join(binDir, name));
  return candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
}

// Software installed on the computer is used unless disabled; dev mode only
// ever works with its mock files.
function useSystemTools() {
  return !isDevMode() && systemTools.isEnabled();
}

// The PHP to run: the downloaded copy if there is one, otherwise a suitable PHP
// that is already installed on the computer. `problem` says why an installed
// PHP was found but cannot be used.
function resolvePhp() {
  const { phpExe, phpIni, phpDir, phpVersion } = getPaths();
  if (fs.existsSync(phpExe) && fs.existsSync(phpIni)) {
    return { source: 'bundled', exe: phpExe, ini: phpIni, cwd: phpDir, version: phpVersion };
  }
  const found = useSystemTools() ? systemTools.findSystemPhp() : null;
  if (found && found.usable) {
    // No -c: an installed PHP keeps using its own php.ini
    return { source: 'system', exe: found.exe, ini: null, cwd: undefined, version: found.version };
  }
  return { source: null, problem: found ? `${found.exe} (${found.version || '?'}): ${found.reason}` : null };
}

// The database server to run, chosen like PHP. Only the program is shared with
// an existing installation: the app starts its own process with its own data.
function resolveDatabase() {
  const server = mariadbBinary('server');
  if (fs.existsSync(server)) {
    return {
      source: 'bundled',
      exe: server,
      installDb: mariadbBinary('installDb'),
      flavor: 'mariadb',
      version: DOWNLOADS.mariadb.version
    };
  }
  const found = useSystemTools() ? systemTools.findSystemDatabase() : null;
  if (found && found.usable) {
    return { source: 'system', exe: found.exe, installDb: found.installDb, flavor: found.flavor, version: found.version };
  }
  return { source: null, problem: found ? `${found.exe} (${found.version || '?'}): ${found.reason}` : null };
}

// "1.46.0-rc.0" -> "1.46.0"; null when there is no version to compare.
function numericVersion(version) {
  const match = /^\d+\.\d+\.\d+/.exec(version || '');
  return match ? match[0] : null;
}

// Whether `version` is of an older branch than the MediaWiki this app
// installs. False when it is unknown: nothing is replaced or upgraded on a guess.
function isOlderBranch(version) {
  const current = numericVersion(version);
  return Boolean(current) && systemTools.compareVersions(current, `${MEDIAWIKI_BRANCH}.0`) < 0;
}

// The MediaWiki release a download gets, as far as is known without asking
// the network: the newest of the branch seen on the release list (see
// latestMediaWikiRelease), else the pinned one
function mediaWikiDownloadVersion() {
  const seen = knownMediaWikiRelease();
  return seen ? seen.version : DOWNLOADS.mediawiki.version;
}

// Where MediaWiki's files come from: already in the data folder, a copy of an
// installation found on the computer, or a download.
function resolveMediaWiki() {
  const { mediaWikiPath, localSettings } = getPaths();
  if (fs.existsSync(path.join(mediaWikiPath, 'index.php'))) {
    const version = readMediaWikiVersion(mediaWikiPath);
    // Files of an older branch that hold no wiki yet (set up before the app
    // moved to a newer MediaWiki) are simply replaced; any release of the
    // pinned branch is fine, as for an installation found on the computer.
    // An installed wiki is kept, and upgraded on request (upgradeMediaWiki).
    const olderBranch = isOlderBranch(version);
    if (fs.existsSync(localSettings) || !olderBranch) {
      return { source: 'installed', dir: mediaWikiPath, version };
    }
  }
  const found = useSystemTools() ? systemTools.findSystemMediaWiki() : null;
  if (found && found.usable) {
    // An installed MediaWiki newer than the available PHP supports cannot be
    // installed; the version this app downloads works with every accepted PHP
    // With no PHP available yet, the one this app would download is what counts
    const phpVersion = resolvePhp().version || DOWNLOADS.php.version;
    const phpTooOld = Boolean(found.minPhp) && systemTools.compareVersions(phpVersion, found.minPhp) < 0;
    if (!phpTooOld) {
      return { source: 'system', dir: found.dir, version: found.version };
    }
    return {
      source: 'download',
      dir: null,
      version: mediaWikiDownloadVersion(),
      problem: `${found.dir} (${found.version}): דורש PHP ${found.minPhp} ומעלה`
    };
  }
  return {
    source: 'download',
    dir: null,
    version: mediaWikiDownloadVersion(),
    // Why an installation found on the computer is not used (e.g. another branch)
    problem: found ? `${found.dir} (${found.version || '?'}): ${found.reason}` : null
  };
}

// The upgrade an installed wiki can get: { from, to }, or null when it is of
// this app's branch (any patch release of it), newer (never downgraded) or of
// unknown version.
function availableUpgrade() {
  const { mediaWikiPath, localSettings } = getPaths();
  if (!fs.existsSync(localSettings)) {
    return null;
  }
  const from = readMediaWikiVersion(mediaWikiPath);
  return isOlderBranch(from) ? { from, to: mediaWikiDownloadVersion() } : null;
}

function readMediaWikiVersion(dir) {
  try {
    const defines = fs.readFileSync(path.join(dir, 'includes', 'Defines.php'), 'utf8');
    const match = /define\(\s*'MW_VERSION'\s*,\s*'([^']+)'/.exec(defines);
    return match ? match[1] : null;
  } catch (error) {
    return null;
  }
}

function requirePhp() {
  const php = resolvePhp();
  if (!php.source) {
    throw new Error('PHP אינו מותקן');
  }
  return php;
}

function requireDatabase() {
  const database = resolveDatabase();
  if (!database.source) {
    throw new Error('שרת מסד הנתונים אינו מותקן');
  }
  return database;
}

function phpArgs(php, args) {
  return php.ini ? ['-c', php.ini, ...args] : args;
}

// A database server refuses to run as root unless told which user to run as.
function runsAsRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

// Options for a database server that shares the computer with other installations.
function dbServerArgs(database, port) {
  const { dataPath, dbDataDir } = getPaths();
  // --no-defaults must come first; it ignores my.ini / my.cnf of other installations
  const args = [
    '--no-defaults',
    `--datadir=${dbDataDir}`,
    `--port=${port}`,
    `--bind-address=${LOOPBACK_HOST}`,
    // Valid for both MariaDB and MySQL
    `--innodb-buffer-pool-size=${bufferPoolSizeMb(os.totalmem())}M`,
    // MariaDB 11.6 and later turn snapshot isolation on by default: a
    // transaction that writes a row another one changed since it read it then
    // fails (error 1020, "Record has changed since last read"). MediaWiki was
    // written for InnoDB's classic REPEATABLE READ and does not expect it: a
    // save while the background work after an import touches the same page
    // answered HTTP 500 (CI on Windows, 8 December 2026; see the sketch).
    // "loose": a server without the setting (MySQL, older MariaDB) ignores it.
    '--loose-innodb-snapshot-isolation=OFF'
  ];
  if (process.platform === 'win32') {
    args.push('--console');
  } else {
    // The default socket and PID file belong to the system-wide server
    let socket = path.join(dataPath, 'mysql.sock');
    if (socket.length > MAX_SOCKET_PATH_LENGTH) {
      socket = path.join(os.tmpdir(), `hamichlol-mysql-${port}.sock`);
    }
    args.push(`--socket=${socket}`, `--pid-file=${path.join(dataPath, 'mysql.pid')}`);
    if (runsAsRoot()) {
      args.push('--user=root');
    }
  }
  if (database.flavor === 'mysql') {
    // MySQL 8 also listens on a second (X protocol) port unless disabled.
    // "loose": servers without the X plugin ignore the option instead of refusing to start.
    args.push('--loose-mysqlx=OFF');
  }
  return args;
}

// One eighth of the memory, so the wiki does not starve the rest of the
// computer, within [128, 1024] MB. Takes the amount as a parameter for testing.
function bufferPoolSizeMb(totalMemoryBytes) {
  const eighthMb = Math.floor(totalMemoryBytes / 8 / (1024 * 1024));
  return Math.min(MAX_BUFFER_POOL_MB, Math.max(MIN_BUFFER_POOL_MB, eighthMb));
}

// Read at call time (not at module load) so the flag can be set after require().
function isDevMode() {
  return process.env.DEV_MODE === 'true';
}

// Run an executable without a shell, so arguments are never interpreted as commands.
function run(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        if (stderr) {
          error.message += `\n${stderr}`;
        }
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function canConnect(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: LOOPBACK_HOST, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

function logOutput(child, label) {
  child.stdout.on('data', data => console.log(`${label}: ${data.toString()}`));
  child.stderr.on('data', data => console.error(`${label} error: ${data.toString()}`));
}

// Spawn a server process and resolve once it accepts TCP connections on `port`.
// Rejects (and kills the process) if it fails to start, exits early or times out.
//
function startError(label, file, error) {
  const wrapped = new Error(`${label} could not be started (${file}): ${error.code || error.message}`);
  wrapped.code = error.code;
  return wrapped;
}

// `key` ('mysql' or 'php') tracks the process while it is still starting, so
// that stopping the servers or a crash at that moment does not leave it behind.
async function spawnServer(label, key, file, args, port, options = {}) {
  let child;
  try {
    child = spawn(file, args, { windowsHide: true, ...options });
  } catch (error) {
    // Windows reports a file that is not a program as just "spawn UNKNOWN"
    throw startError(label, file, error);
  }
  startingServers.set(key, { child, port });
  writeRunState();
  try {
    return await waitUntilListening(label, child, port);
  } finally {
    startingServers.delete(key);
  }
}

async function waitUntilListening(label, child, port) {
  let failure = null;
  child.once('error', error => {
    failure = failure || startError(label, child.spawnfile, error);
  });
  child.once('exit', code => {
    failure = failure || new Error(`${label} exited with code ${code}`);
  });
  logOutput(child, label);

  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (!failure) {
    if (await canConnect(port)) {
      return child;
    }
    if (Date.now() > deadline) {
      failure = new Error(`${label} did not start listening on port ${port} in time`);
      break;
    }
    await delay(250);
  }

  try {
    await terminate(child);
  } catch (error) {
    console.error(`${label} could not be stopped after it failed to start: ${error.message}`);
  }
  throw failure;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for process to exit')), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Kill a child process and wait until it has really exited, so its files and
// port are free again. Rejects if it is still running after a forced kill.
async function terminate(child) {
  child.kill();
  try {
    await waitForExit(child, PROCESS_KILL_TIMEOUT_MS);
  } catch (error) {
    child.kill('SIGKILL');
    await waitForExit(child, PROCESS_KILL_TIMEOUT_MS);
  }
}

// ---------------------------------------------------------------------------
// Leftover processes from a previous run
//
// If the app crashed or was killed, Windows does not stop its child processes.
// A leftover MariaDB keeps the database locked, so the next start would fail.
// The PIDs of running servers are saved to run-state.json and cleaned up on start.
// ---------------------------------------------------------------------------

function readRunState() {
  try {
    const state = JSON.parse(fs.readFileSync(getPaths().runStateFile, 'utf8'));
    // A damaged file must not stop the servers from ever starting again
    return state && typeof state === 'object' ? state : {};
  } catch (error) {
    return {};
  }
}

// Entries of servers this process could not confirm as stopped; they are kept in
// the file so a later start can try again.
let unresolvedRunState = {};

// A command-line argument only this app's server has, so that another server
// started from the same program is never mistaken for a leftover of ours.
function dbProcessMarker() {
  return `--datadir=${getPaths().dbDataDir}`;
}

function phpProcessMarker() {
  return getPaths().mediaWikiPath;
}

// What tells a maintenance script of this app's wiki: the runner it was started with
function maintenanceProcessMarker() {
  return path.join(getPaths().mediaWikiPath, 'maintenance', 'run.php');
}

function writeRunState() {
  const { runStateFile } = getPaths();
  const state = { ...unresolvedRunState };
  // Maintenance scripts (imports, the background work after them): a crash
  // can leave them running too, writing to a database that is stopped under
  // them at the next start
  const scripts = [...maintenanceChildren]
    .filter(child => child.pid && child.exitCode === null && child.signalCode === null)
    .map(child => ({ pid: child.pid, exe: child.spawnfile, marker: maintenanceProcessMarker() }));
  if (scripts.length > 0 || state.maintenance) {
    state.maintenance = [...(state.maintenance || []), ...scripts];
    if (state.maintenance.length === 0) {
      delete state.maintenance;
    }
  }
  if (mysqlProcess) {
    state.mysql = { pid: mysqlProcess.pid, port: mysqlPort, exe: mysqlProcess.spawnfile, marker: dbProcessMarker() };
  }
  if (phpProcess) {
    state.php = { pid: phpProcess.pid, port: phpPort, exe: phpProcess.spawnfile, marker: phpProcessMarker() };
  }
  // Servers that are still starting are saved too, in case the app dies meanwhile
  const markers = { mysql: dbProcessMarker(), php: phpProcessMarker() };
  for (const [key, { child, port }] of startingServers) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      state[key] = { pid: child.pid, port, exe: child.spawnfile, marker: markers[key] };
    }
  }
  if (Object.keys(state).length === 0) {
    fs.rmSync(runStateFile, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(runStateFile), { recursive: true });
  fs.writeFileSync(runStateFile, JSON.stringify(state, null, 2));
}

// Full command line of a running process. Throws when it cannot be read.
async function readCommandLine(pid) {
  if (process.platform === 'linux') {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ');
  }
  if (process.platform === 'win32') {
    return run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
    ]);
  }
  // macOS and other Unix systems; -ww: do not truncate the command
  return run('ps', ['-ww', '-o', 'command=', '-p', String(pid)]);
}

// Whether `pid` has exited and only waits to be reaped (Linux; false elsewhere
// or when it cannot be told).
function isZombie(pid) {
  if (process.platform !== 'linux') {
    return false;
  }
  try {
    // "pid (name) state ...": the name may hold spaces and parentheses
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return /^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2));
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

// Whether the process saved in a run-state entry is still this app's server:
// 'ours'    - alive, and its command line has the program and our marker
// 'gone'    - exited, or the PID now belongs to some other process
// 'unknown' - alive, but its command line could not be read
async function identifyProcess(entry) {
  const { pid, exe, marker } = entry || {};
  if (!Number.isInteger(pid) || pid <= 0 || typeof exe !== 'string' || typeof marker !== 'string' || !marker) {
    return 'gone';
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') {
      return 'gone';
    }
  }

  let commandLine;
  try {
    commandLine = await readCommandLine(pid);
    // Linux shows an empty command line for a process that has exited but is
    // not reaped yet (a zombie: gone), and also, for a moment, for one in the
    // middle of starting a program (alive): read it again rather than take
    // the second for the first
    for (let attempt = 0; process.platform === 'linux' && !commandLine.trim() && attempt < 20; attempt++) {
      if (isZombie(pid)) {
        return 'gone';
      }
      await delay(10);
      commandLine = await readCommandLine(pid);
    }
    if (!commandLine.trim()) {
      return isZombie(pid) ? 'gone' : 'unknown';
    }
  } catch (error) {
    // The process may have exited between the two checks
    try {
      process.kill(pid, 0);
    } catch (killError) {
      if (killError.code !== 'EPERM') {
        return 'gone';
      }
    }
    return 'unknown';
  }

  if (process.platform === 'win32') {
    commandLine = commandLine.toLowerCase();
    return commandLine.includes(path.basename(exe).toLowerCase()) && commandLine.includes(marker.toLowerCase())
      ? 'ours' : 'gone';
  }
  return commandLine.includes(exe) && commandLine.includes(marker) ? 'ours' : 'gone';
}

// Resolves true once the process of `entry` is no longer ours.
async function waitForEntryExit(entry, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await identifyProcess(entry)) === 'gone') {
      return true;
    }
    await delay(250);
  }
  return false;
}

function killPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    // Already gone
  }
}

// Stop one leftover server. Returns false if it could not be confirmed as
// stopped, in which case its entry has to stay in the run state.
async function stopLeftover(label, entry, gracefulStop) {
  const identity = await identifyProcess(entry);
  if (identity === 'gone') {
    return true;
  }
  if (identity === 'unknown') {
    console.error(`Cannot verify leftover ${label} server (pid ${entry.pid}); leaving it alone`);
    return false;
  }

  console.log(`Stopping leftover ${label} server (pid ${entry.pid})`);
  if (gracefulStop) {
    try {
      await gracefulStop(entry);
      if (await waitForEntryExit(entry, MYSQL_SHUTDOWN_TIMEOUT_MS)) {
        return true;
      }
    } catch (error) {
      console.error(`Graceful shutdown of leftover ${label} failed: ${error.message}`);
    }
  }
  killPid(entry.pid);
  if (await waitForEntryExit(entry, PROCESS_KILL_TIMEOUT_MS)) {
    return true;
  }
  killPid(entry.pid, 'SIGKILL');
  return waitForEntryExit(entry, PROCESS_KILL_TIMEOUT_MS);
}

async function cleanupStaleProcesses() {
  const state = readRunState();
  const unresolved = {};

  // Maintenance scripts first, while their database still runs
  const ownScripts = new Set([...maintenanceChildren].map(child => child.pid));
  for (const script of Array.isArray(state.maintenance) ? state.maintenance : []) {
    if (!ownScripts.has(script.pid) && !(await stopLeftover('maintenance script', script))) {
      unresolved.maintenance = [...(unresolved.maintenance || []), script];
    }
  }

  const stalePhp = state.php;
  if (stalePhp && !(phpProcess && phpProcess.pid === stalePhp.pid) &&
      !(await stopLeftover('PHP', stalePhp))) {
    unresolved.php = stalePhp;
  }

  const staleMysql = state.mysql;
  if (staleMysql && !(mysqlProcess && mysqlProcess.pid === staleMysql.pid) &&
      !(await stopLeftover('MySQL', staleMysql, entry => mysqlAdminShutdown(entry.port)))) {
    unresolved.mysql = staleMysql;
  }

  unresolvedRunState = unresolved;
  writeRunState();
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Validate and normalise the installation settings coming from the UI.
// `commonPasswords` (a Set) enables the check against MediaWiki's list of
// common passwords; without it that one check is skipped.
function validateConfig(config, { commonPasswords = null } = {}) {
  const fields = ['dbName', 'dbUser', 'dbPassword', 'wikiName', 'adminUser', 'adminPassword'];
  const result = {};
  for (const field of fields) {
    const value = config && config[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`השדה ${field} חסר`);
    }
    result[field] = value;
  }

  result.dbName = result.dbName.trim();
  result.dbUser = result.dbUser.trim();
  result.wikiName = result.wikiName.trim();
  result.adminUser = result.adminUser.trim();

  if (!IDENTIFIER_RE.test(result.dbName)) {
    throw new Error('שם מסד הנתונים יכול להכיל רק אותיות לטיניות, ספרות וקו תחתון');
  }
  if (RESERVED_DB_NAMES.includes(result.dbName.toLowerCase())) {
    throw new Error(`השם ${result.dbName} שמור לשימוש שרת מסד הנתונים. יש לבחור שם אחר`);
  }
  if (!DB_USER_RE.test(result.dbUser)) {
    throw new Error('שם המשתמש למסד הנתונים יכול להכיל רק אותיות לטיניות, ספרות וקו תחתון, עד 32 תווים');
  }
  if (!result.wikiName || !result.adminUser) {
    throw new Error('יש למלא שם אתר ושם משתמש מנהל');
  }
  // MediaWiki's installer refuses these too, but only after the database exists
  const usernameError = adminValidation.validateAdminUsername(result.adminUser);
  if (usernameError) {
    throw new Error(usernameError);
  }
  const passwordError = adminValidation.validateAdminPassword(result.adminPassword, result.adminUser, { commonPasswords });
  if (passwordError) {
    throw new Error(passwordError);
  }

  return result;
}

// Live check of the administrator's name and password for the settings form.
// Uses the common password list of the MediaWiki files already in the data
// folder, when there are any. Never logs the password.
function checkAdminCredentials({ adminUser, adminPassword } = {}) {
  const commonPasswords = adminValidation.loadCommonPasswords(getPaths().mediaWikiPath);
  const user = typeof adminUser === 'string' ? adminUser : '';
  const password = typeof adminPassword === 'string' ? adminPassword : '';
  const usernameError = adminValidation.validateAdminUsername(user);
  const canonical = adminValidation.canonicalUsername(user);
  return {
    usernameError,
    canonicalUsername: usernameError ? null : canonical,
    passwordRules: adminValidation.checkAdminPassword(password, user, { commonPasswords })
      .map(({ id, label, ok, skipped }) => ({ id, label, ok, skipped: Boolean(skipped) })),
    passwordError: adminValidation.validateAdminPassword(password, user, { commonPasswords })
  };
}

// SQL that (re)creates the wiki database and user. Values are escaped by mysql2.
// The database is dropped first so a previously failed installation can be
// retried; it is only called while MediaWiki is not installed yet.
function buildDatabaseSetupQueries({ dbName, dbUser, dbPassword }) {
  return [
    mysql.format('DROP DATABASE IF EXISTS ??', [dbName]),
    mysql.format('CREATE DATABASE ??', [dbName]),
    mysql.format("CREATE USER IF NOT EXISTS ?@'localhost' IDENTIFIED BY ?", [dbUser, dbPassword]),
    mysql.format("ALTER USER ?@'localhost' IDENTIFIED BY ?", [dbUser, dbPassword]),
    mysql.format("GRANT ALL PRIVILEGES ON ??.* TO ?@'localhost'", [dbName, dbUser])
  ];
}

function replacePhpSetting(source, name, expression) {
  const pattern = new RegExp(`^\\$${name}\\s*=.*;[ \\t]*$`, 'm');
  if (!pattern.test(source)) {
    throw new Error(`The setting $${name} was not found in LocalSettings.php`);
  }
  return source.replace(pattern, () => `$${name} = ${expression};`);
}

// Distribution packages of MediaWiki (Debian, Ubuntu) point the cache and the
// error logs at system folders such as /var/cache/mediawiki, which only the
// web server's user may write to; every page then fails for an ordinary user.
// This block, appended to LocalSettings.php, keeps them inside the wiki folder.
const LOCAL_PATHS_MARKER = '# Added by Hamichlol Offline: keep caches and logs inside this folder';
const LOCAL_PATHS_SETTINGS = [
  LOCAL_PATHS_MARKER,
  '$wgCacheDirectory = "$IP/cache";',
  'if ( $wgDBerrorLog ) {',
  '\t$wgDBerrorLog = "$IP/cache/dberror.log";',
  '}',
  "foreach ( [ 'exception', 'error', 'fatal' ] as $hamichlolLogGroup ) {",
  '\tif ( isset( $wgDebugLogGroups[$hamichlolLogGroup] ) ) {',
  '\t\t$wgDebugLogGroups[$hamichlolLogGroup] = "$IP/cache/$hamichlolLogGroup.log";',
  '\t}',
  '}',
  'unset( $hamichlolLogGroup );',
  ''
].join('\n');

// MediaWiki's file cache serves anonymous page views as ready-made HTML files,
// skipping PHP rendering and most database queries. It is a separate block from
// the local paths so that existing installations can receive it when the servers
// start (see applyPerformanceSettings).
const PERFORMANCE_MARKER = '# Added by Hamichlol Offline: performance settings';
const PERFORMANCE_SETTINGS = [
  PERFORMANCE_MARKER,
  '$wgUseFileCache = true;',
  '$wgFileCacheDirectory = "$IP/cache/html";',
  '// Pages can depend on the date, and MediaWiki keeps a cached page until the',
  '// page itself changes: cached pages expire when the day (UTC) changes',
  "$wgCacheEpoch = max( $wgCacheEpoch, gmdate( 'Ymd' ) . '000000' );",
  '// Category and file pages list other pages, and MediaWiki does not throw',
  '// their cached copies away when those lists change',
  "$wgHooks['HTMLFileCache::useFileCache'][] = static function ( $context ) {",
  '\treturn !in_array( $context->getTitle()->getNamespace(), [ NS_CATEGORY, NS_FILE ], true );',
  '};',
  ''
].join('\n');

function addPerformanceSettings(source) {
  if (source.includes(PERFORMANCE_MARKER)) {
    return source;
  }
  return `${source.replace(/\s*$/, '')}\n\n${PERFORMANCE_SETTINGS}`;
}

// Idempotent: a file that already has the block is not rewritten. Failing to
// tune must not stop the wiki from starting, so problems are only logged.
function applyPerformanceSettings(filePath) {
  try {
    const source = fs.readFileSync(filePath, 'utf8');
    const updated = addPerformanceSettings(source);
    if (updated !== source) {
      fs.writeFileSync(filePath, updated);
    }
  } catch (error) {
    console.error(`Failed to apply performance settings: ${error.message}`);
  }
}

// Make LocalSettings.php independent of the ports chosen at install time:
// the server URL is detected per request and the DB port comes from the environment.
function patchLocalSettings(filePath) {
  let source = fs.readFileSync(filePath, 'utf8');
  source = replacePhpSetting(source, 'wgServer', 'WebRequest::detectServer()');
  source = replacePhpSetting(
    source,
    'wgDBserver',
    `'${LOOPBACK_HOST}:' . ( getenv( '${DB_PORT_ENV}' ) ?: '${DEFAULT_MYSQL_PORT}' )`
  );
  if (!source.includes(LOCAL_PATHS_MARKER)) {
    source = `${source.replace(/\s*$/, '')}\n\n${LOCAL_PATHS_SETTINGS}`;
  }
  fs.writeFileSync(filePath, addPerformanceSettings(source));
}

// `sourceDir` is where the files are now; `finalDir` is where PHP will run from.
function configurePhpIni(sourceDir, finalDir) {
  const phpIni = path.join(sourceDir, 'php.ini');
  let content = fs.readFileSync(path.join(sourceDir, 'php.ini-development'), 'utf8');
  // Without an explicit extension_dir, Windows PHP looks for extensions in C:\php\ext
  content = content.replace(
    /^;\s*extension_dir\s*=\s*"ext"[ \t]*(?=\r?$)/m,
    () => `extension_dir = "${path.join(finalDir, 'ext')}"`
  );
  for (const extension of PHP_EXTENSIONS) {
    content = content.replace(
      // Only trailing blanks may follow, so line endings and neighbours are kept
      new RegExp(`^;extension=${extension}[ \\t]*(?=\\r?$)`, 'm'),
      `extension=${extension}`
    );
  }
  content = content.replace(OPCACHE_EXTENSION_LINE, 'zend_extension=opcache');
  fs.writeFileSync(phpIni, content);
}

// php.ini files generated by earlier versions of the app do not load OPcache.
// Only the app's own php.ini is changed, never the one of an installed PHP, and
// a file without the commented line (such as the dev-mode stand-in) is left alone.
function enableOpcacheInPhpIni(php) {
  if (php.source !== 'bundled') {
    return;
  }
  try {
    const content = fs.readFileSync(php.ini, 'utf8');
    const updated = content.replace(OPCACHE_EXTENSION_LINE, 'zend_extension=opcache');
    if (updated !== content) {
      fs.writeFileSync(php.ini, updated);
    }
  } catch (error) {
    console.error(`Failed to enable OPcache: ${error.message}`);
  }
}

function phpServerSettingArgs() {
  return Object.entries(PHP_SERVER_SETTINGS).flatMap(([name, value]) => ['-d', `${name}=${value}`]);
}

function phpString(value) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function isDatabaseInitialized() {
  return fs.existsSync(path.join(getPaths().dbDataDir, 'mysql'));
}

// What has already been done, so the UI can resume after the app restarts.
function getStatus() {
  const paths = getPaths();
  const php = resolvePhp();
  const database = resolveDatabase();
  const mediawiki = resolveMediaWiki();
  const downloaded =
    php.source !== null &&
    database.source !== null &&
    isDatabaseInitialized() &&
    mediawiki.source === 'installed';
  const installed = fs.existsSync(paths.localSettings);
  const running = isDevMode() ? devServer !== null : phpProcess !== null && mysqlProcess !== null;

  return {
    downloaded,
    installed,
    running,
    phpPort: running ? phpPort : null,
    mysqlPort: running ? mysqlPort : null,
    devMode: isDevMode(),
    // What each component is (or will be) taken from: 'bundled' = downloaded by
    // the app, 'system' = installed on the computer, null = has to be downloaded
    tools: {
      php: { source: php.source, version: php.version || null, path: php.exe || null, problem: php.problem || null },
      database: {
        source: database.source,
        version: database.version || null,
        flavor: database.flavor || null,
        path: database.exe || null,
        problem: database.problem || null
      },
      mediawiki: { source: mediawiki.source, version: mediawiki.version, path: mediawiki.dir, problem: mediawiki.problem || null }
    },
    // An installed wiki of an older MediaWiki: { from, to }, else null
    upgrade: availableUpgrade(),
    // Why synchronisation with the site must not run now: { reason, since,
    // message, details }, else null. The sync features check it before they
    // import, update or upload anything.
    syncBlocked: syncBlock(),
    canDownloadServers: canDownloadServers(),
    versions: {
      php: DOWNLOADS.php.version,
      mariadb: DOWNLOADS.mariadb.version,
      mediawiki: mediaWikiDownloadVersion()
    }
  };
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

// Save `url` to `filePath`, following redirects.
// Download `url` into memory. The archive is never written to disk: on
// Windows, a scanner can keep a freshly written archive with thousands of
// entries (MediaWiki) locked for minutes, without reporting anything.
// With `maxBytes` (an extension's archive), more than that is refused before
// it is all read: by its Content-Length when the server sends one, and by
// counting as it arrives (what the transport unpacked, when the server sent
// it compressed). The large downloads (MediaWiki, PHP, MariaDB) have no cap.
async function downloadFile(url, { maxBytes = null } = {}) {
  const response = await fetchImpl(url, downloadOptions(url, { redirect: 'follow' }));
  if (response.status === 429) {
    throw new RateLimitedError(url, response.headers && response.headers.get('retry-after'));
  }
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
  }
  if (!maxBytes) {
    return Buffer.from(await response.arrayBuffer());
  }
  const tooBig = () => new Error('the download is larger than an extension can be');
  const declared = Number(response.headers && response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body.cancel().catch(() => {});
    throw tooBig();
  }
  const chunks = [];
  let length = 0;
  // Leaving the loop early cancels the stream
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) {
      throw tooBig();
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, length);
}

async function downloadFirstAvailable(urls, options = {}) {
  let lastError = null;
  const limited = new Set();
  for (const url of urls) {
    let host;
    try {
      host = new URL(url).host;
    } catch (error) {
      host = url;
    }
    // Not again from a server that just asked to be left alone
    if (limited.has(host)) {
      continue;
    }
    try {
      console.log(`Downloading ${url}`);
      return await downloadFile(url, options);
    } catch (error) {
      console.error(`Download failed from ${url}: ${error.message}`);
      if (error instanceof RateLimitedError) {
        limited.add(error.host);
      }
      lastError = error;
    }
  }
  throw lastError;
}

// Download an archive (zip, or tar.gz) and extract it into `targetDir`. Work
// happens in temporary paths and the result is renamed into place only when
// complete, so an interrupted download is never mistaken for a finished one.
// On Windows a scanner (antivirus, internet filter) that checks files which
// were just written keeps them locked for a while; moving or deleting them, or
// a folder holding them, then fails with EPERM, EBUSY or EACCES. Such
// operations are retried, for up to a minute.
const LOCK_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const lockRetry = { attempts: 120, delayMs: 500 };

async function retryWhileLocked(file, action) {
  for (let attempt = 1; ; attempt++) {
    try {
      return action();
    } catch (error) {
      if (process.platform !== 'win32' || !LOCK_ERROR_CODES.has(error.code)) {
        throw error;
      }
      if (attempt >= lockRetry.attempts) {
        const locked = new Error(
          `אין גישה לקובץ ${file} (${error.code}). ייתכן שתוכנה אחרת, למשל אנטי-וירוס ` +
          'או מסנן אינטרנט, סורקת אותו. כדאי לנסות שוב בעוד כמה דקות'
        );
        locked.code = error.code;
        throw locked;
      }
      await delay(lockRetry.delayMs);
    }
  }
}

function removePath(target) {
  return retryWhileLocked(target, () => fs.rmSync(target, { recursive: true, force: true }));
}

// Clean-up that must not hide the error that made it necessary; whatever is
// left is removed at the start of the next attempt.
async function removeQuietly(target) {
  try {
    await removePath(target);
  } catch (error) {
    console.error(`Could not remove ${target}: ${error.message}`);
  }
}

// Unpack a .tar.gz archive (`data`, in memory) into the existing folder `dir`.
// Written for the branch archives of Wikimedia's Gerrit (gitiles' +archive),
// which hold only folders and files; links of either kind are not created, and
// an entry whose name would land outside `dir` (absolute, "..", a drive or a
// backslash) rejects the whole archive. Understands the long names of POSIX
// (pax) and GNU tar. An archive that arrives already unpacked from gzip (a
// server that sent it with Content-Encoding: gzip) is read as it is.
const TAR_BLOCK = 512;
// Limits that are generous for an extension (TwoColConflict's REL1_46
// archive, December 2026: about 381 KB packed, 231 entries): an archive past
// one of them is refused, so a small hostile download cannot fill the memory
// or the disk (1.5 MB of gzip expands to 1.5 GB)
const TAR_MAX_PACKED = 32 * 1024 * 1024;
const TAR_MAX_UNPACKED = 128 * 1024 * 1024;
const TAR_MAX_ENTRIES = 20000;

function tarString(block, start, length) {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

function tarNumber(block, start, length) {
  const text = tarString(block, start, length).trim();
  if (!/^[0-7]*$/.test(text)) {
    throw new Error('the archive is damaged (a number in a tar header is not octal)');
  }
  return text ? parseInt(text, 8) : 0;
}

// The "path" record of a pax extended header, or null
function paxPath(data) {
  let found = null;
  let at = 0;
  // Records are "<length> <key>=<value>\n", the length in bytes and counting itself
  while (at < data.length && data[at] !== 0) {
    const space = data.indexOf(0x20, at);
    const length = space === -1 ? NaN : Number(data.subarray(at, space).toString('ascii'));
    if (!Number.isInteger(length) || length <= space - at + 1 || at + length > data.length) {
      throw new Error('the archive is damaged (a pax header cannot be read)');
    }
    const record = data.subarray(space + 1, at + length).toString('utf8').replace(/\n$/, '');
    if (record.startsWith('path=')) {
      found = record.slice('path='.length);
    }
    at += length;
  }
  return found;
}

// The path of entry `name` under `dir`, or null for the folder itself; throws
// for a name that would leave it
function tarEntryPath(dir, name) {
  const parts = name.split('/').filter(part => part !== '' && part !== '.');
  if (name.startsWith('/') || parts.some(part => part === '..' || part.includes('\\') || part.includes(':'))) {
    throw new Error(`the archive has an entry outside its folder (${name})`);
  }
  if (parts.length === 0) {
    return null;
  }
  const root = path.resolve(dir);
  const target = path.resolve(root, ...parts);
  if (!target.startsWith(root + path.sep)) {
    throw new Error(`the archive has an entry outside its folder (${name})`);
  }
  return target;
}

function extractTarGz(data, dir, { maxPacked = TAR_MAX_PACKED, maxUnpacked = TAR_MAX_UNPACKED, maxEntries = TAR_MAX_ENTRIES } = {}) {
  const tooBig = () => new Error('the archive is larger than an extension can be');
  let tar = data;
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    if (data.length > maxPacked) {
      throw tooBig();
    }
    try {
      tar = zlib.gunzipSync(data, { maxOutputLength: maxUnpacked });
    } catch (error) {
      if (error.code === 'ERR_BUFFER_TOO_LARGE') {
        throw tooBig();
      }
      throw new Error(`the archive is not a valid .tar.gz file (${error.message})`);
    }
  } else if (data.length > maxUnpacked) {
    throw tooBig();
  }
  let offset = 0;
  let longName = null;
  let sawEnd = false;
  let entries = 0;
  // Every header counts towards the cap, the records that only describe the
  // next entry too (pax, global, long names)
  let headers = 0;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    // The end: zero blocks. POSIX asks for two; GNU tar 1.35 and git archive
    // 2.43 write at least two and pad with zeros to 10240 bytes (checked
    // here, December 2026). Gerrit's archives come from JGit, whose writer
    // was not checked: one zero block is taken as the end, but everything
    // after it must be zeros too. A stream that stops without a zero block,
    // even on a block boundary, is cut off (an archive unpacked from gzip on
    // the way has no gzip check of its length left)
    if (header.every(byte => byte === 0)) {
      if (!tar.subarray(offset).every(byte => byte === 0)) {
        throw new Error('the archive is damaged (data after its end)');
      }
      sawEnd = true;
      break;
    }
    // The checksum counts its own field as spaces
    let sum = 0;
    for (let i = 0; i < TAR_BLOCK; i++) {
      sum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (sum !== tarNumber(header, 148, 8)) {
      throw new Error('the archive is not a valid tar file (a header checksum does not match)');
    }
    const size = tarNumber(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const content = tar.subarray(offset, offset + size);
    if (content.length < size) {
      throw new Error('the archive is cut off');
    }
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    headers += 1;
    if (headers > maxEntries) {
      throw tooBig();
    }

    if (type === 'x') {
      longName = paxPath(content) || longName;
      continue;
    }
    if (type === 'L') {
      longName = tarString(content, 0, content.length);
      continue;
    }
    if (type === 'g') {
      // Global header (git archive writes the commit there)
      continue;
    }
    let name = longName;
    longName = null;
    if (name === null) {
      name = tarString(header, 0, 100);
      const prefix = tarString(header, 257, 6) === 'ustar' ? tarString(header, 345, 155) : '';
      if (prefix) {
        name = `${prefix}/${name}`;
      }
    }
    const target = tarEntryPath(dir, name);
    entries += 1;
    if (target === null) {
      continue;
    }
    // An old-style folder: a file entry whose name ends in "/"
    if (type === '5' || ((type === '0' || type === '7') && name.endsWith('/') && size === 0)) {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === '0' || type === '7') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    } else if (type === '1' || type === '2') {
      console.warn(`Not unpacking the link ${name}`);
    } else {
      throw new Error(`the archive has an entry of a kind that is not unpacked (${name}, type ${type})`);
    }
  }
  if (!sawEnd) {
    throw new Error('the archive is cut off');
  }
  if (entries === 0) {
    throw new Error('the archive is empty');
  }
}

// With `sha256`, an archive whose checksum differs is rejected before anything is unpacked.
// `format`: 'zip' (the default) or 'tar.gz'.
async function downloadAndExtract(urls, targetDir, { stripRootFolder = false, prepare, sha256, format = 'zip', maxBytes = null } = {}) {
  const partialDir = `${targetDir}.partial`;
  // Left behind by earlier versions, which saved the archive before extracting it
  await removeQuietly(`${targetDir}.zip`);
  await removePath(partialDir);
  fs.mkdirSync(partialDir, { recursive: true });

  try {
    const zipData = await downloadFirstAvailable(urls, { maxBytes });
    if (sha256 && crypto.createHash('sha256').update(zipData).digest('hex') !== sha256) {
      throw new Error('הקובץ שהורד אינו תואם לסכום הביקורת (SHA-256) שפורסם');
    }
    if (format === 'tar.gz') {
      extractTarGz(zipData, partialDir);
    } else {
      new AdmZip(zipData).extractAllTo(partialDir, true);
    }

    let root = partialDir;
    if (stripRootFolder) {
      const entries = fs.readdirSync(partialDir);
      if (entries.length === 1 && fs.statSync(path.join(partialDir, entries[0])).isDirectory()) {
        root = path.join(partialDir, entries[0]);
      }
    }

    if (prepare) {
      prepare(root, targetDir);
    }

    await removePath(targetDir);
    await retryWhileLocked(targetDir, () => fs.renameSync(root, targetDir));
  } finally {
    await removeQuietly(partialDir);
  }
}

// The newest release of the pinned PHP branch, from the list windows.php.net
// publishes: { version, url, sha256 }. Throws when the list cannot be read or
// does not look as expected; everything taken from it is checked, since it
// decides what is downloaded and the name of the folder it goes to.
// The text at `url`, or a rejection after RELEASES_TIMEOUT_MS
async function fetchReleaseList(url) {
  // Raced as well as aborted: not every fetch implementation honours the signal
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timed out'));
    }, RELEASES_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([fetchImpl(url, downloadOptions(url, { redirect: 'follow', signal: controller.signal })), timeout]);
    if (response.status === 429) {
      throw new RateLimitedError(url, response.headers && response.headers.get('retry-after'));
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await Promise.race([response.text(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readPhpReleases() {
  const { releases, build } = DOWNLOADS.php;
  if (!releases) {
    throw new Error('no release list');
  }
  const list = JSON.parse(await fetchReleaseList(releases));
  const entry = list && list[PHP_BRANCH];
  const version = entry && entry.version;
  const zip = entry && entry[build] && entry[build].zip;
  if (typeof version !== 'string' || !new RegExp(`^${PHP_BRANCH.replace('.', '\\.')}\\.\\d{1,3}$`).test(version)) {
    throw new Error(`no release of PHP ${PHP_BRANCH} in the list`);
  }
  if (!zip || zip.path !== phpZipName(version) || typeof zip.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(zip.sha256)) {
    throw new Error(`no ${build} file of PHP ${version} in the list`);
  }
  return { version, url: new URL(zip.path, releases).href, sha256: zip.sha256.toLowerCase() };
}

// readPhpReleases(), or null (logged) when the list cannot be used or offers
// nothing newer than the pinned release
// A server that limits the requests (429) is an error, not a list that cannot
// be read: the pinned release is on the same server, and is not asked for at once
async function latestPhpRelease() {
  try {
    const latest = await readPhpReleases();
    return systemTools.compareVersions(latest.version, DOWNLOADS.php.version) >= 0 ? latest : null;
  } catch (error) {
    console.error(`Could not read the list of PHP releases: ${error.message}`);
    if (error instanceof RateLimitedError) {
      throw error;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// The newest MediaWiki release of the branch (see versions.js)
//
// Read from the directory listing of releases.wikimedia.org: the newest
// mediawiki-<branch>.<n>.zip (not the -core or .patch files, nor a release
// candidate), never older than the pinned release. The version last seen is
// kept in mediawiki-release.json, so the status (which is synchronous) can
// name what a download will get.
// ---------------------------------------------------------------------------

const MEDIAWIKI_RELEASE_FILE = 'mediawiki-release.json';

// The newest release of the branch in a directory listing, or null
function newestMediaWikiInListing(html) {
  const pattern = new RegExp(`href="mediawiki-(${MEDIAWIKI_BRANCH.replace('.', '\\.')}\\.\\d{1,3})\\.zip"`, 'g');
  let newest = null;
  for (const [, version] of html.matchAll(pattern)) {
    if (!newest || systemTools.compareVersions(version, newest) > 0) {
      newest = version;
    }
  }
  return newest;
}

// The release last seen on the list ({ version, url }), if it is of this
// branch and not older than the pinned one; else null
function knownMediaWikiRelease() {
  if (!DOWNLOADS.mediawiki.releases) {
    return null;
  }
  let seen;
  try {
    seen = JSON.parse(fs.readFileSync(path.join(dataPath, MEDIAWIKI_RELEASE_FILE), 'utf8'));
  } catch (error) {
    return null;
  }
  const version = seen && seen.version;
  if (typeof version !== 'string' || !version.startsWith(`${MEDIAWIKI_BRANCH}.`) || !numericVersion(version) ||
      systemTools.compareVersions(version, DOWNLOADS.mediawiki.version) < 0) {
    return null;
  }
  return { version, url: mediaWikiZipUrl(version) };
}

function mediaWikiZipUrl(version) {
  return new URL(`mediawiki-${version}.zip`, DOWNLOADS.mediawiki.releases).href;
}

// Ask the release list for the newest release of the branch: { version, url },
// or null (logged) when the list cannot be read or offers nothing newer than
// the pinned release. What it finds is kept for the status.
// `rateLimitedThrows`: a server that limits the requests (429) is an error,
// not a list that cannot be read (for a download, which would ask it next)
async function latestMediaWikiRelease({ rateLimitedThrows = false } = {}) {
  const { releases } = DOWNLOADS.mediawiki;
  // Dev mode downloads nothing real
  if (!releases || isDevMode()) {
    return null;
  }
  let newest;
  try {
    newest = newestMediaWikiInListing(await fetchReleaseList(releases));
  } catch (error) {
    console.error(`Could not read the list of MediaWiki releases: ${error.message}`);
    if (error instanceof RateLimitedError && rateLimitedThrows) {
      // The releases are on the same server: not asked for them at once
      throw error;
    }
    return null;
  }
  if (!newest || systemTools.compareVersions(newest, DOWNLOADS.mediawiki.version) < 0) {
    return null;
  }
  try {
    fs.mkdirSync(dataPath, { recursive: true });
    fs.writeFileSync(path.join(dataPath, MEDIAWIKI_RELEASE_FILE), JSON.stringify({ version: newest, checkedAt: new Date().toISOString() }));
  } catch (error) {
    console.error(`Could not keep the newest MediaWiki release: ${error.message}`);
  }
  return { version: newest, url: mediaWikiZipUrl(newest) };
}

// Where to download MediaWiki from: the newest release of the branch first,
// the pinned one if that fails. { version, urls }
async function mediaWikiDownload() {
  const latest = await latestMediaWikiRelease({ rateLimitedThrows: true });
  if (!latest || latest.version === DOWNLOADS.mediawiki.version) {
    return { version: DOWNLOADS.mediawiki.version, urls: DOWNLOADS.mediawiki.urls };
  }
  return { version: latest.version, urls: [latest.url, ...DOWNLOADS.mediawiki.urls] };
}

// ---------------------------------------------------------------------------
// Extensions downloaded next to MediaWiki (EXTENSION_DOWNLOADS in versions.js)
//
// Never in the way: a download that fails, or an archive that does not pass
// the checks, is logged and leaves the wiki as it was, without the extension
// (wiki-settings enables an extension only when its folder is there). The
// folder appears whole or not at all (downloadAndExtract), and a file in it
// records the branch it was downloaded for, so an upgrade to a new branch of
// MediaWiki fetches the matching one. A folder without that file is not the
// app's (e.g. put there by the user) and is left alone.
// ---------------------------------------------------------------------------

const EXTENSION_STAMP_FILE = 'hamichlol-download.json';
// When an automatic download last failed, per extension and branch: tried
// again a day later, not at every start of a computer without internet
const EXTENSION_DOWNLOADS_FILE = 'extension-downloads.json';
const EXTENSION_RETRY_MS = 24 * 60 * 60 * 1000;

// The branch the app downloaded the extension in `dir` for, or null
function downloadedExtensionBranch(dir) {
  try {
    const stamp = JSON.parse(fs.readFileSync(path.join(dir, EXTENSION_STAMP_FILE), 'utf8'));
    return stamp && typeof stamp.branch === 'string' ? stamp.branch : null;
  } catch (error) {
    return null;
  }
}

// Whether `version` ("1.46.2") meets a `requires` constraint of
// extension.json, such as ">= 1.46" or ">= 1.46.0 < 1.47". A constraint that
// cannot be read is not met.
function meetsRequirement(version, constraint) {
  const current = numericVersion(version);
  const term = /^\s*(>=|<=|>|<|==|=)?\s*(\d+(?:\.\d+){0,2})\s*,?/;
  let rest = typeof constraint === 'string' ? constraint : '';
  if (!current || !rest.trim()) {
    return false;
  }
  while (rest.trim()) {
    const match = term.exec(rest);
    if (!match) {
      return false;
    }
    rest = rest.slice(match[0].length);
    const wanted = match[2].split('.').concat(['0', '0']).slice(0, 3).join('.');
    const difference = systemTools.compareVersions(current, wanted);
    const met = {
      '>=': difference >= 0,
      '>': difference > 0,
      '<=': difference <= 0,
      '<': difference < 0
    }[match[1]];
    if (!(met === undefined ? difference === 0 : met)) {
      return false;
    }
  }
  return true;
}

// Throws unless `dir` holds extension `name` that runs on MediaWiki `version`
function checkDownloadedExtension(dir, name, version) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'extension.json'), 'utf8'));
  } catch (error) {
    throw new Error(`the archive has no readable extension.json (${error.message})`);
  }
  if (!manifest || manifest.name !== name) {
    throw new Error(`the archive's extension.json is not ${name}'s`);
  }
  const required = manifest.requires && manifest.requires.MediaWiki;
  if (!meetsRequirement(version, required)) {
    throw new Error(`${name} requires MediaWiki ${required || '(unknown)'}, and the wiki is ${version}`);
  }
}

function readExtensionFailures() {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dataPath, EXTENSION_DOWNLOADS_FILE), 'utf8'));
    return record && typeof record === 'object' ? record : {};
  } catch (error) {
    return {};
  }
}

function recordExtensionFailure(name, branch, failedAt) {
  try {
    const record = readExtensionFailures();
    if (failedAt === null) {
      delete record[name];
    } else {
      record[name] = { branch, failedAt };
    }
    fs.mkdirSync(dataPath, { recursive: true });
    fs.writeFileSync(path.join(dataPath, EXTENSION_DOWNLOADS_FILE), JSON.stringify(record, null, 2));
  } catch (error) {
    console.error(`Could not record the download of ${name}: ${error.message}`);
  }
}

// Make sure the MediaWiki tree in `mediaWikiDir` has the downloaded extensions
// of its branch. Never throws. `throttled`: skip an extension whose download
// for this branch failed less than a day ago. `from`: an older tree whose
// downloaded extensions are reused when they are of the same branch.
// Returns { name: 'present' | 'downloaded' | 'not-ours' | 'skipped' | 'failed' }.
async function ensureDownloadedExtensions(mediaWikiDir, { throttled = false, from = null, now = Date.now() } = {}) {
  const results = {};
  const version = readMediaWikiVersion(mediaWikiDir);
  const branch = extensionBranch(numericVersion(version));
  for (const [name, download] of Object.entries(EXTENSION_DOWNLOADS)) {
    const target = path.join(mediaWikiDir, 'extensions', name);
    try {
      // HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS: the window's tests (e2e) run
      // the app on a fake wiki, and must not reach Gerrit. A switch for tests
      // alone, not a setting: nothing else is skipped with it
      if (isDevMode() || !branch || process.env.HAMICHLOL_TEST_NO_EXTENSION_DOWNLOADS === '1') {
        results[name] = 'skipped';
        continue;
      }
      if (fs.existsSync(path.join(target, 'extension.json'))) {
        const downloaded = downloadedExtensionBranch(target);
        if (!downloaded) {
          results[name] = 'not-ours';
          continue;
        }
        if (downloaded === branch) {
          results[name] = 'present';
          continue;
        }
      }
      const old = from ? path.join(from, 'extensions', name) : null;
      if (old && downloadedExtensionBranch(old) === branch) {
        checkDownloadedExtension(old, name, version);
        await removePath(target);
        linkOrCopyTree(old, target);
        results[name] = 'present';
        continue;
      }
      const urls = download.urls(branch);
      // No address: downloads switched off (the unit tests' default)
      if (urls.length === 0) {
        results[name] = 'skipped';
        continue;
      }
      const failure = readExtensionFailures()[name];
      if (throttled && failure && failure.branch === branch && Number.isFinite(failure.failedAt) &&
          failure.failedAt <= now && now - failure.failedAt < EXTENSION_RETRY_MS) {
        results[name] = 'skipped';
        continue;
      }
      console.log(`Downloading the ${name} extension (${branch})...`);
      try {
        await downloadAndExtract(urls, target, {
          format: download.format,
          // Stopped once past what extractTarGz would take anyway
          maxBytes: TAR_MAX_PACKED,
          // Gerrit's archive has the files at its root; one with a single top
          // folder (as GitHub's had) is read too
          stripRootFolder: true,
          prepare: root => {
            checkDownloadedExtension(root, name, version);
            fs.writeFileSync(path.join(root, EXTENSION_STAMP_FILE), JSON.stringify({ branch, downloadedAt: new Date(now).toISOString() }));
          }
        });
      } catch (error) {
        recordExtensionFailure(name, branch, now);
        throw error;
      }
      recordExtensionFailure(name, branch, null);
      console.log(`The ${name} extension (${branch}) is ready`);
      results[name] = 'downloaded';
    } catch (error) {
      // The wiki works without it (MediaWiki's own screen instead)
      console.error(`Could not get the ${name} extension (${branch}): ${error.message}`);
      results[name] = 'failed';
    }
  }
  return results;
}

// For a wiki that is installed: download what is missing in the background,
// once at a time. It is used from the next start of the servers, whose
// settings update (update.php, with a copy of the database) takes it in.
let extensionDownload = null;

function updateDownloadedExtensions() {
  const { mediaWikiPath, localSettings } = getPaths();
  if (!extensionDownload) {
    extensionDownload = (fs.existsSync(localSettings) ? ensureDownloadedExtensions(mediaWikiPath, { throttled: true }) : Promise.resolve({}))
      .finally(() => {
        extensionDownload = null;
      });
  }
  return extensionDownload;
}

function preparePhp(root, finalDir) {
  configurePhpIni(root, finalDir);
}

// How a PHP release is checked to run; the unit tests, whose PHP folders hold
// no real program, replace it
let phpCheck = dir => phpRuns(dir);
function setPhpCheck(check) {
  phpCheck = check;
}

// Download the newest PHP release of the branch, or the pinned release when
// that fails or does not run. Returns the version that was installed.
async function downloadPhp() {
  const { serverPath } = getPaths();
  const latest = await latestPhpRelease();
  if (latest && fs.existsSync(path.join(serverPath, `php-${latest.version}.failed`))) {
    console.log(`PHP ${latest.version} did not start here before; downloading PHP ${DOWNLOADS.php.version}`);
  } else if (latest) {
    try {
      console.log(`Downloading PHP ${latest.version}...`);
      const dir = path.join(serverPath, `php-${latest.version}`);
      await downloadAndExtract([latest.url], dir, { prepare: preparePhp, sha256: latest.sha256 });
      if (!(await phpCheck(dir))) {
        // Set aside only when the pinned release runs instead: when neither
        // does, the computer is at fault (a missing runtime, say), not the release
        await recoverFromFailedPhp(latest.version, new Error('php -v failed'));
      }
      return getPaths().phpVersion;
    } catch (error) {
      if (error instanceof RateLimitedError) {
        throw error;
      }
      console.error(`PHP ${latest.version} could not be downloaded (${error.message}); downloading PHP ${DOWNLOADS.php.version}`);
    }
  }
  console.log(`Downloading PHP ${DOWNLOADS.php.version}...`);
  await downloadAndExtract(DOWNLOADS.php.urls, path.join(serverPath, `php-${DOWNLOADS.php.version}`), { prepare: preparePhp });
  return DOWNLOADS.php.version;
}

// A release downloaded next to the one in use, which serves the wiki, is
// checked before it can run it: one whose php.exe does not run here is
// renamed to "<folder>.failed" at once, so that no start ever picks it.
// Returns whether it runs.
async function setAsideUnlessRuns(dir) {
  if (await phpCheck(dir)) {
    return true;
  }
  fs.rmSync(`${dir}.failed`, { recursive: true, force: true });
  fs.renameSync(dir, `${dir}.failed`);
  return false;
}

// Whether the PHP in `dir` runs at all, with its own php.ini
async function phpRuns(dir) {
  try {
    await run(path.join(dir, 'php.exe'), ['-c', path.join(dir, 'php.ini'), '-v'], { cwd: dir, timeout: 15000 });
    return true;
  } catch (error) {
    return false;
  }
}

// When the PHP release that runs could not be started: if the release itself
// is at fault (its php.exe does not even run; a taken port or a slow start is
// not its fault), it is renamed to "<folder>.failed", so that it is neither
// run nor downloaded again, and a release that does run takes its place: the
// one before it, or else the pinned release, downloaded first. Nothing is
// renamed until that other release has been checked, so a computer that is
// offline, or where no release runs, keeps what it has. Returns whether
// another release is ready to be started.
async function recoverFromFailedPhp(version, error, runs = phpCheck) {
  const { serverPath } = getPaths();
  const versions = usablePhpVersions(serverPath);
  const dirOf = release => path.join(serverPath, `php-${release}`);
  if (versions[0] !== version || await runs(dirOf(version))) {
    return false;
  }

  let replacement = versions[1];
  if (!replacement) {
    const pinned = DOWNLOADS.php.version;
    if (version === pinned || !canDownloadServers()) {
      return false;
    }
    console.error(`PHP ${version} does not run (${error.message}); downloading PHP ${pinned}`);
    try {
      await downloadAndExtract(DOWNLOADS.php.urls, dirOf(pinned), { prepare: preparePhp });
    } catch (downloadError) {
      console.error(`PHP ${pinned} could not be downloaded: ${downloadError.message}`);
      return false;
    }
    replacement = pinned;
  }
  if (!(await runs(dirOf(replacement)))) {
    console.error(`PHP ${replacement} does not run either; keeping PHP ${version}`);
    return false;
  }

  try {
    fs.rmSync(`${dirOf(version)}.failed`, { recursive: true, force: true });
    fs.renameSync(dirOf(version), `${dirOf(version)}.failed`);
  } catch (renameError) {
    console.error(`Could not set PHP ${version} aside: ${renameError.message}`);
    return false;
  }
  console.error(`PHP ${version} does not run (${error.message}); using PHP ${replacement}`);
  return true;
}

// Remove the PHP releases older than `version`, which runs now
async function removeOlderPhp(version) {
  const { serverPath } = getPaths();
  for (const older of usablePhpVersions(serverPath).filter(other => systemTools.compareVersions(other, version) < 0)) {
    await removeQuietly(path.join(serverPath, `php-${older}`));
    console.log(`Removed PHP ${older}, replaced by PHP ${version}`);
  }
}

// Look for a newer PHP release of the branch and download it next to the one
// in use; it runs from the next start. For a PHP the app downloaded itself,
// at most once a day, and never in the way: the list has a short timeout,
// nothing changes until a download is complete and checked, and failures are
// only logged (a computer without internet keeps its PHP). Returns the
// version downloaded, or null.
const PHP_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PHP_UPDATE_FILE = 'php-update-check.json';
let phpUpdate = null;

function updatePhp({ now = Date.now() } = {}) {
  if (!phpUpdate) {
    phpUpdate = checkForPhpUpdate(now)
      .catch(error => {
        console.error(`Could not update PHP: ${error.message}`);
        return null;
      })
      .finally(() => {
        phpUpdate = null;
      });
  }
  return phpUpdate;
}

async function checkForPhpUpdate(now) {
  if (isDevMode() || !canDownloadServers()) {
    return null;
  }
  const php = resolvePhp();
  if (php.source !== 'bundled') {
    return null;
  }
  const stateFile = path.join(dataPath, PHP_UPDATE_FILE);
  let checkedAt = null;
  try {
    checkedAt = JSON.parse(fs.readFileSync(stateFile, 'utf8')).checkedAt;
  } catch (error) {
    // Never checked, or a damaged file: check now
  }
  if (Number.isFinite(checkedAt) && checkedAt <= now && now - checkedAt < PHP_UPDATE_INTERVAL_MS) {
    return null;
  }

  // Recorded before the list is read: a computer without internet, or a list
  // or file that cannot be used, is tried again a day later, not at every start
  fs.writeFileSync(stateFile, JSON.stringify({ checkedAt: now }));
  const latest = await readPhpReleases();
  // Never a release older than the pinned one, even from a list that lags
  // behind, and nothing that is not newer than the one in use
  if (systemTools.compareVersions(latest.version, DOWNLOADS.php.version) < 0 ||
      systemTools.compareVersions(latest.version, php.version) <= 0) {
    return null;
  }
  const target = path.join(getPaths().serverPath, `php-${latest.version}`);
  if (fs.existsSync(`${target}.failed`)) {
    return null;
  }
  console.log(`Downloading PHP ${latest.version} (PHP ${php.version} is in use)...`);
  await downloadAndExtract([latest.url], target, { prepare: preparePhp, sha256: latest.sha256 });
  if (!(await setAsideUnlessRuns(target))) {
    console.error(`PHP ${latest.version} does not run here; keeping PHP ${php.version}`);
    return null;
  }
  console.log(`PHP ${latest.version} is ready and runs from the next start`);
  return latest.version;
}

async function initializeDatabase() {
  const { dbDataDir } = getPaths();
  const partialDir = `${dbDataDir}.partial`;
  await removePath(partialDir);

  const database = requireDatabase();
  const asRoot = runsAsRoot() ? ['--user=root'] : [];
  if (database.flavor === 'mysql') {
    // MySQL has no separate install tool; root gets an empty password, as with MariaDB
    await run(database.exe, ['--no-defaults', '--initialize-insecure', `--datadir=${partialDir}`, ...asRoot]);
  } else if (process.platform === 'win32') {
    await run(database.installDb, [`--datadir=${partialDir}`]);
  } else {
    await run(database.installDb, [
      '--no-defaults',
      `--datadir=${partialDir}`,
      // Password-less root over TCP, like the Windows tool sets up. The server
      // only listens on the loopback interface.
      '--auth-root-authentication-method=normal',
      '--skip-test-db',
      ...asRoot
    ]);
  }
  await removePath(dbDataDir);
  await retryWhileLocked(dbDataDir, () => fs.renameSync(partialDir, dbDataDir));
  console.log('MySQL data directory initialized');
}

function assertCanDownload(name, problem) {
  if (canDownloadServers()) {
    return;
  }
  const details = problem ? ` נמצאה התקנה שאינה מתאימה: ${problem}.` : '';
  throw new Error(
    `${name} אינו מותקן במחשב, והורדה אוטומטית נתמכת רק ב-Windows.${details} יש להתקין את ${name} ולנסות שוב`
  );
}

// Copy a MediaWiki installation found on the computer into the data folder, so
// the existing installation (and its wiki, if any) is never modified.
async function copyMediaWiki(sourceDir, targetDir) {
  const partialDir = `${targetDir}.partial`;
  // Per-wiki state of the existing installation; a fresh wiki starts without it
  const skipped = ['LocalSettings.php', 'images', 'cache'];
  // Compared in one canonical form: on Windows the copy reports paths in a
  // different spelling from the one it was given
  const root = path.toNamespacedPath(path.resolve(sourceDir));
  const isSkipped = source => skipped.includes(path.relative(root, path.toNamespacedPath(path.resolve(source))));
  await removePath(partialDir);

  try {
    fs.cpSync(sourceDir, partialDir, {
      recursive: true,
      // Distribution packages are full of symlinks into other system folders
      dereference: true,
      filter: source => !isSkipped(source)
    });
    fs.mkdirSync(path.join(partialDir, 'images'), { recursive: true });
    fs.mkdirSync(path.join(partialDir, 'cache'), { recursive: true });
    await removePath(targetDir);
    await retryWhileLocked(targetDir, () => fs.renameSync(partialDir, targetDir));
  } finally {
    await removeQuietly(partialDir);
  }
}

// Contents of the stand-in files dev mode writes instead of real downloads.
// removeDevStandIns() recognises them by the same values.
const DEV_STAND_INS = {
  php: 'MOCK PHP EXE',
  mariadb: 'MOCK MARIADB EXE',
  mediaWiki: '<?php echo "Mock MediaWiki"; ?>',
  installer: '<?php echo "Mock Installer"; ?>',
  // Start of the stand-in LocalSettings.php; the rest holds the chosen names
  localSettings: '<?php\n// Mock LocalSettings.php for development\n'
};

function createMockServers() {
  const { phpDir, phpExe, phpIni, mariadbDir, dbDataDir, mediaWikiPath } = getPaths();

  if (!fs.existsSync(phpIni)) {
    fs.mkdirSync(phpDir, { recursive: true });
    fs.writeFileSync(phpExe, DEV_STAND_INS.php);
    fs.writeFileSync(phpIni, PHP_EXTENSIONS.map(extension => `extension=${extension}`).join('\n'));
  }

  const binDir = path.join(mariadbDir, 'bin');
  if (!fs.existsSync(binDir)) {
    fs.mkdirSync(binDir, { recursive: true });
    for (const kind of Object.keys(MARIADB_BINARIES)) {
      fs.writeFileSync(path.join(binDir, MARIADB_BINARIES[kind][0]), DEV_STAND_INS.mariadb);
    }
  }

  fs.mkdirSync(path.join(dbDataDir, 'mysql'), { recursive: true });

  if (!fs.existsSync(path.join(mediaWikiPath, 'index.php'))) {
    fs.mkdirSync(path.join(mediaWikiPath, 'maintenance'), { recursive: true });
    fs.writeFileSync(path.join(mediaWikiPath, 'index.php'), DEV_STAND_INS.mediaWiki);
    fs.writeFileSync(path.join(mediaWikiPath, 'maintenance', 'install.php'), DEV_STAND_INS.installer);
    // A short extract of the wikimedia/common-passwords list, in its format
    const commonPasswords = path.join(mediaWikiPath, adminValidation.COMMON_PASSWORDS_FILE);
    fs.mkdirSync(path.dirname(commonPasswords), { recursive: true });
    fs.writeFileSync(commonPasswords, [
      '<?php return [',
      ...['123456', 'password', '12345678', 'qwerty', '123456789', 'qwertyuiop', '1234567890',
        '1q2w3e4r5t', 'q1w2e3r4t5', 'password123', 'iloveyou12', 'pic\\\'s']
        .map(entry => `'${entry}' => 1,`),
      '',
      '];',
      ''
    ].join('\n'));
  }
}

// Whether `file` starts with `marker`, or with `exact` holds nothing else.
// Reads only that many bytes: a real server program is a large file.
function fileStartsWith(file, marker, { exact = false } = {}) {
  const expected = Buffer.from(marker);
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    if (exact && fs.fstatSync(fd).size !== expected.length) {
      return false;
    }
    const actual = Buffer.alloc(expected.length);
    return fs.readSync(fd, actual, 0, expected.length, 0) === expected.length && actual.equals(expected);
  } catch (error) {
    // Missing, a folder or unreadable: not a stand-in
    return false;
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

// The empty folder dev mode creates in place of an initialized database. A
// real database is never empty: it is created elsewhere and moved into place.
function isDevStandInDatabase(dbDataDir) {
  try {
    const entries = fs.readdirSync(dbDataDir);
    return entries.length === 1 && entries[0] === 'mysql' && fs.readdirSync(path.join(dbDataDir, 'mysql')).length === 0;
  } catch (error) {
    return false;
  }
}

// Earlier versions ran dev mode in the real data folder. Its stand-ins there
// look like downloaded servers and an installed wiki, so starting fails and the
// real programs are never downloaded. Remove them, and only them; run once
// before the data folder is used. Never in dev mode, which needs them.
async function removeDevStandIns() {
  if (isDevMode()) {
    return;
  }
  const { phpDir, phpExe, mariadbDir, dbDataDir, mediaWikiPath, localSettings } = getPaths();
  const remove = async (target, what) => {
    await removePath(target);
    console.log(`Removed dev mode's stand-in ${what}: ${target}`);
  };

  if (fileStartsWith(phpExe, DEV_STAND_INS.php, { exact: true })) {
    await remove(phpDir, 'PHP');
  }
  if (fileStartsWith(path.join(mariadbDir, 'bin', MARIADB_BINARIES.server[0]), DEV_STAND_INS.mariadb, { exact: true })) {
    await remove(mariadbDir, 'MariaDB');
  }
  if (isDevStandInDatabase(dbDataDir)) {
    await remove(dbDataDir, 'database');
  }
  if (fileStartsWith(localSettings, DEV_STAND_INS.localSettings)) {
    await remove(localSettings, 'LocalSettings.php');
  }
  // A real LocalSettings.php next to it is kept, and so is its folder
  if (fileStartsWith(path.join(mediaWikiPath, 'index.php'), DEV_STAND_INS.mediaWiki, { exact: true }) &&
      !fs.existsSync(localSettings)) {
    await remove(mediaWikiPath, 'MediaWiki');
  }
}

// Download required server files. Components that are already present are skipped.
async function downloadServers() {
  const { serverPath, mariadbDir, mediaWikiPath } = getPaths();
  fs.mkdirSync(serverPath, { recursive: true });

  // In dev mode, we'll simulate the downloads with dummy files
  if (isDevMode()) {
    console.log('DEV MODE: Simulating server downloads');
    createMockServers();
    return true;
  }

  // An upgrade that was cut off is finished or undone before anything else
  await recoverInterruptedUpgrade();

  // Look again for installed software: it may have been added since the last check
  systemTools.resetCache();

  const php = resolvePhp();
  if (php.source === 'system') {
    console.log(`Using installed PHP ${php.version} (${php.exe})`);
  } else if (!php.source) {
    assertCanDownload('PHP', php.problem);
    await downloadPhp();
  }

  const database = resolveDatabase();
  if (database.source === 'system') {
    console.log(`Using installed ${database.flavor} ${database.version} (${database.exe})`);
  } else if (!database.source) {
    assertCanDownload('MariaDB', database.problem);
    console.log(`Downloading MariaDB ${DOWNLOADS.mariadb.version}...`);
    await downloadAndExtract(DOWNLOADS.mariadb.urls, mariadbDir, { stripRootFolder: true });
  }

  if (!isDatabaseInitialized()) {
    await initializeDatabase();
  }

  // Only ever replace an incomplete or outdated MediaWiki folder that holds no
  // wiki; an installed wiki is upgraded by upgradeMediaWiki() instead
  const mediawiki = resolveMediaWiki();
  if (mediawiki.source !== 'installed') {
    if (fs.existsSync(getPaths().localSettings)) {
      throw new Error('תיקיית MediaWiki פגומה: LocalSettings.php קיים אך קבצי MediaWiki חסרים');
    }
    if (mediawiki.source === 'system') {
      console.log(`Copying installed MediaWiki ${mediawiki.version} from ${mediawiki.dir}`);
      await copyMediaWiki(mediawiki.dir, mediaWikiPath);
    } else {
      const download = await mediaWikiDownload();
      console.log(`Downloading MediaWiki ${download.version}...`);
      await downloadAndExtract(download.urls, mediaWikiPath, { stripRootFolder: true });
    }
  }
  // Before the installation, whose settings then enable them; failures are only logged
  if (!fs.existsSync(getPaths().localSettings)) {
    await ensureDownloadedExtensions(mediaWikiPath);
  }

  console.log('All servers downloaded successfully');
  return true;
}

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

// Ask the database server on `port` to shut down cleanly. Done over SQL so no
// extra admin tool has to be located.
async function mysqlAdminShutdown(port) {
  const connection = await mysql.createConnection({
    host: LOOPBACK_HOST, port, user: 'root', connectTimeout: MYSQL_CONNECT_TIMEOUT_MS
  });
  // The server closes the connection while shutting down
  connection.on('error', () => {});
  // A server that accepts the connection but never answers must not block the
  // forced kill that follows a failed graceful shutdown
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out waiting for the SHUTDOWN command')), MYSQL_SHUTDOWN_TIMEOUT_MS);
  });
  try {
    await Promise.race([connection.query('SHUTDOWN'), timeout]);
  } finally {
    clearTimeout(timer);
    connection.destroy();
  }
}

// When one server dies on its own, stop the other one too. Otherwise the app
// would report "not running" while a server it can no longer stop keeps going.
function stopSurvivor(exitedLabel, survivor) {
  if (stopping || !survivor) {
    return;
  }
  console.error(`${exitedLabel} server exited unexpectedly; stopping the other server`);
  stopServers().catch(error => console.error(`Failed to stop servers: ${error.message}`));
}

// Start MariaDB if it is not running yet. Resolves with its port once it accepts connections.
async function startMysql() {
  if (mysqlProcess) {
    return mysqlPort;
  }

  await cleanupStaleProcesses();

  const database = requireDatabase();
  const port = await portfinder.getPortPromise({ port: DEFAULT_MYSQL_PORT });
  const child = await spawnServer('MySQL', 'mysql', database.exe, dbServerArgs(database, port), port);

  mysqlProcess = child;
  mysqlPort = port;
  writeRunState();
  child.once('exit', () => {
    if (mysqlProcess === child) {
      mysqlProcess = null;
      mysqlPort = null;
      writeRunState();
      stopSurvivor('MySQL', phpProcess);
    }
    events.emit('change');
  });
  return port;
}

// Start the PHP built-in web server. MySQL must already be running.
async function startPhp() {
  if (phpProcess) {
    return phpPort;
  }

  await cleanupStaleProcesses();

  const { mediaWikiPath } = getPaths();
  const php = requirePhp();
  // Also here: the settings, which do it too, are not rewritten after a failed update
  wikiSettings.prepareBundledPrograms(mediaWikiPath);
  const port = await portfinder.getPortPromise({ port: DEFAULT_PHP_PORT });
  enableOpcacheInPhpIni(php);
  let child;
  try {
    child = await spawnServer(
      'PHP',
      'php',
      php.exe,
      phpArgs(php, [...phpServerSettingArgs(), '-S', `${LOOPBACK_HOST}:${port}`, '-t', mediaWikiPath]),
      port,
      { cwd: php.cwd, env: { ...process.env, [DB_PORT_ENV]: String(mysqlPort) } }
    );
  } catch (error) {
    // A newer PHP release that does not start: set it aside, run the one before
    if (php.source === 'bundled' && await recoverFromFailedPhp(php.version, error)) {
      return startPhp();
    }
    throw error;
  }
  if (php.source === 'bundled') {
    // Only once the newer release serves the wiki
    removeOlderPhp(php.version).catch(error => console.error(`Could not remove older PHP releases: ${error.message}`));
  }

  phpProcess = child;
  phpPort = port;
  writeRunState();
  child.once('exit', () => {
    if (phpProcess === child) {
      phpProcess = null;
      phpPort = null;
      writeRunState();
      stopSurvivor('PHP', mysqlProcess);
    }
    events.emit('change');
  });
  return port;
}

// Run install.php. Its own messages are kept, but the command line is not: it
// holds the passwords, and Node puts it into the error message of a failed run.
async function runInstaller(file, args, options) {
  try {
    return await run(file, args, options);
  } catch (error) {
    const output = `${error.stderr || ''}\n${error.stdout || ''}`;
    const details = output
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .filter(line => !args.some(arg => /^--(?:pass|dbpass|installdbpass)=/.test(arg) && line.includes(arg.slice(arg.indexOf('=') + 1))))
      .slice(-5)
      .join('\n');
    const reason = error.code === 'ENOENT' ? 'PHP לא נמצא' : details || `קוד יציאה ${error.code}`;
    throw new Error(`תוכנית ההתקנה של MediaWiki נכשלה. אפשר לתקן את ההגדרות ולנסות שוב.\n${reason}`);
  }
}

async function createDatabase(config) {
  const connection = await mysql.createConnection({ host: LOOPBACK_HOST, port: mysqlPort, user: 'root' });
  try {
    for (const query of buildDatabaseSetupQueries(config)) {
      await connection.query(query);
    }
  } finally {
    await connection.end();
  }
}

// Install MediaWiki
async function installMediaWiki(rawConfig) {
  const { mediaWikiPath, localSettings } = getPaths();
  // Everything install.php would refuse is checked before the database is created
  const config = validateConfig(rawConfig, { commonPasswords: adminValidation.loadCommonPasswords(mediaWikiPath) });
  const { dbName, dbUser, dbPassword, wikiName, adminUser, adminPassword } = config;

  // Never install over a wiki that a cut-off upgrade has moved aside
  await recoverInterruptedUpgrade();
  await recoverInterruptedSettingsUpdate();

  if (fs.existsSync(localSettings)) {
    throw new Error('MediaWiki כבר מותקן (הקובץ LocalSettings.php קיים)');
  }

  // In dev mode, simulate installation without actually running commands
  if (isDevMode()) {
    console.log('DEV MODE: Simulating MediaWiki installation');
    console.log(`Creating database: ${dbName} with user: ${dbUser}`);
    console.log(`Installing MediaWiki with name: ${wikiName} and admin: ${adminUser}`);

    fs.writeFileSync(
      localSettings,
      `${DEV_STAND_INS.localSettings}$wgSitename = ${phpString(wikiName)};\n$wgDBname = ${phpString(dbName)};\n` +
      `$wgLanguageCode = ${phpString(WIKI_LANGUAGE)};\n`
    );

    return true;
  }

  // The installer needs a running database server. It is stopped again afterwards
  // (unless it was already running), so the app is never left half-started.
  const mysqlWasRunning = mysqlProcess !== null;
  await startMysql();
  try {
    await createDatabase(config);

    const php = requirePhp();
    await runInstaller(
      php.exe,
      phpArgs(php, [
        path.join(mediaWikiPath, 'maintenance', 'install.php'),
        '--dbtype=mysql',
        `--dbserver=${LOOPBACK_HOST}:${mysqlPort}`,
        `--dbname=${dbName}`,
        `--dbuser=${dbUser}`,
        `--dbpass=${dbPassword}`,
        `--installdbuser=${dbUser}`,
        `--installdbpass=${dbPassword}`,
        '--dbprefix=mw_',
        `--server=http://localhost:${DEFAULT_PHP_PORT}`,
        '--scriptpath=',
        // Content and interface language: sets $wgLanguageCode in LocalSettings.php
        `--lang=${WIKI_LANGUAGE}`,
        `--pass=${adminPassword}`,
        wikiName,
        adminUser
      ]),
      { cwd: mediaWikiPath }
    );
  } finally {
    if (!mysqlWasRunning) {
      await stopMysql().catch(error => console.error(`Failed to stop MySQL: ${error.message}`));
      writeRunState();
    }
  }

  patchLocalSettings(localSettings);
  // The extensions' schema update runs on the first start (syncWikiSettings)
  wikiSettings.writeSettings(mediaWikiPath);
  console.log('MediaWiki installed successfully');
  return true;
}

// Start PHP and MySQL servers
async function startServers() {
  // Never start on a half-upgraded wiki; a crash in the middle of the swap
  // also leaves no wiki in place until this has run. Nor on settings whose
  // schema update was cut off, or whose restore did not finish.
  await recoverInterruptedUpgrade();
  await recoverInterruptedSettingsUpdate();

  if (!getStatus().installed) {
    throw new Error('MediaWiki עדיין לא הותקן');
  }

  // In dev mode, simulate server start
  if (isDevMode()) {
    if (!devServer) {
      phpPort = await portfinder.getPortPromise({ port: DEFAULT_PHP_PORT });
      mysqlPort = await portfinder.getPortPromise({ port: DEFAULT_MYSQL_PORT });

      console.log('DEV MODE: Simulating server start');
      console.log(`Mock PHP server started at http://localhost:${phpPort}`);
      console.log(`Mock MySQL server started at port ${mysqlPort}`);

      const http = require('http');
      const server = http.createServer((req, res) => {
        // Mimic MediaWiki: every page refuses to be shown inside a frame
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
        const otherPage = req.url !== '/';
        res.end(`
          <html dir="rtl" lang="${WIKI_LANGUAGE}">
            <head><meta charset="utf-8"><title>המכלול - אתר בדיקה</title></head>
            <body style="font-family: Arial; direction: rtl; padding: 20px;">
              <h1>${otherPage ? 'דף בדיקה' : 'המכלול אופליין - אתר בדיקה'}</h1>
              <p>זהו אתר דמה לצורך בדיקת האפליקציה במצב "על יבש".</p>
              <p>פורט PHP: ${phpPort}</p>
              <p>פורט MySQL: ${mysqlPort}</p>
              <p><a id="internal-link" href="/index.php?title=Test">דף בדיקה</a></p>
              <p><a id="external-link" href="https://www.example.org/">קישור חיצוני</a></p>
              <p><a id="new-window-link" href="https://www.example.org/new" target="_blank">קישור בחלון חדש</a></p>
            </body>
          </html>
        `);
      });

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(phpPort, LOOPBACK_HOST, resolve);
      });
      devServer = server;
    }

    return { phpPort, mysqlPort };
  }

  // Installations made before the file cache was added get its settings here
  applyPerformanceSettings(getPaths().localSettings);

  const mysqlWasRunning = mysqlProcess !== null;
  try {
    // Starts the database server: first, whatever else is due, so a problem
    // with it is reported as such; the schema update runs on this same server.
    // PHP (the wiki) only starts once the database matches the settings: the
    // new ones after a successful update, the previous ones after a failed one.
    await syncWikiSettings();
    await startPhp();
  } catch (error) {
    // Half-started servers would be reported as "not running", with no way to stop them
    if (!mysqlWasRunning) {
      await stopMysql().catch(stopError => console.error(`Failed to stop MySQL: ${stopError.message}`));
      writeRunState();
    }
    throw error;
  }

  return { phpPort, mysqlPort };
}

async function stopMysql() {
  if (!mysqlProcess) {
    return;
  }

  const child = mysqlProcess;
  const port = mysqlPort;

  try {
    await mysqlAdminShutdown(port);
    await waitForExit(child, MYSQL_SHUTDOWN_TIMEOUT_MS);
    console.log('MySQL shut down gracefully');
  } catch (error) {
    console.error(`MySQL graceful shutdown failed, force killing: ${error.message}`);
    // Throws if the process survives; the handle and run state are then kept
    await terminate(child);
  }

  if (mysqlProcess === child) {
    mysqlProcess = null;
    mysqlPort = null;
  }
}

// Stop all servers
async function stopServers() {
  // Maintenance scripts first, while their database still runs: those the
  // hooks stop, then any other (an import in progress)
  for (const hook of [...beforeStopHooks]) {
    try {
      await hook();
    } catch (error) {
      console.error(`Failed to stop a maintenance script: ${error.message}`);
    }
  }
  for (const child of [...maintenanceChildren]) {
    try {
      await terminate(child);
    } catch (error) {
      console.error(`Failed to stop a maintenance script: ${error.message}`);
    }
  }

  if (devServer) {
    const server = devServer;
    devServer = null;
    await new Promise(resolve => {
      server.close(() => resolve());
      // Do not wait for idle keep-alive connections (e.g. the wiki frame's)
      server.closeAllConnections();
    });
    console.log('Mock PHP server stopped');
  }

  const wasRunning = phpProcess !== null || mysqlProcess !== null || startingServers.size > 0;

  stopping = true;
  try {
    // Servers caught in the middle of starting; their pending start then fails
    for (const { child } of [...startingServers.values()]) {
      await terminate(child);
    }
    if (phpProcess) {
      await terminate(phpProcess);
      phpProcess = null;
      phpPort = null;
    }
    await stopMysql();
  } finally {
    stopping = false;
    if (wasRunning) {
      writeRunState();
    }
    for (const hook of [...afterStopHooks]) {
      try {
        hook();
      } catch (error) {
        console.error(`An after-stop hook failed: ${error.message}`);
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Maintenance scripts for synchronisation with the site
//
// The sync features run MediaWiki's maintenance scripts (importDump,
// refreshLinks, ...) on the wiki while its servers run. Some run for hours in
// the background. stopServers() stops every one of them before it stops the
// servers (and calls the beforeStop hooks before that, so the background work
// knows it was stopped and does not start again), so none is left writing to
// a database that is going away.
// ---------------------------------------------------------------------------

// The maintenance scripts running now
const maintenanceChildren = new Set();

// Kept from the output of a maintenance script, for its error message: the end
// of the output tells why it failed
const MAINTENANCE_OUTPUT_TAIL = 64 * 1024;

// Functions stopServers() awaits before it stops anything, and calls once it
// has stopped them (whether it succeeded or not)
const beforeStopHooks = new Set();
const afterStopHooks = new Set();

function beforeStop(hook) {
  beforeStopHooks.add(hook);
  return () => beforeStopHooks.delete(hook);
}

function afterStop(hook) {
  afterStopHooks.add(hook);
  return () => afterStopHooks.delete(hook);
}

// The last lines of a script's output, without the backtrace of an exception,
// which would push out the message itself
function outputTail(output, lines = 6) {
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .filter(line => !/^(#\d+ |Backtrace:$)/.test(line)).slice(-lines).join('\n');
}

// Start the maintenance script `script` (a name run.php knows, e.g.
// 'importDump') with `args` on the wiki. The database server must run.
// Returns { child, done }: `done` resolves with the script's output, or
// rejects with a message that names `label` (Hebrew) and ends with the end of
// its output. `onOutput(text, stream)` receives each piece of output as it
// comes ('stdout' or 'stderr'); `input`, a
// readable stream, is piped to the script's standard input.
function startMaintenance(script, args, { label = script, onOutput, input } = {}) {
  if (!mysqlProcess && !isDevMode()) {
    throw new Error('שרת מסד הנתונים אינו פועל');
  }
  const { mediaWikiPath } = getPaths();
  const php = requirePhp();
  const runner = path.join(mediaWikiPath, 'maintenance', 'run.php');
  const child = spawn(php.exe, phpArgs(php, [runner, script, ...args]), {
    cwd: mediaWikiPath,
    windowsHide: true,
    // LocalSettings.php takes the database port from here
    env: { ...process.env, [DB_PORT_ENV]: String(mysqlPort) },
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe']
  });
  if (input) {
    input.on('error', error => {
      console.error(`Could not read the input of ${script}: ${error.message}`);
      child.kill();
    });
    // The script may stop reading (it failed, or was stopped)
    child.stdin.on('error', () => {});
    child.once('close', () => input.destroy());
    input.pipe(child.stdin);
  }
  maintenanceChildren.add(child);
  writeRunState();
  child.once('close', () => {
    maintenanceChildren.delete(child);
    writeRunState();
  });
  let output = '';
  const collect = stream => text => {
    output = (output + text).slice(-MAINTENANCE_OUTPUT_TAIL);
    if (onOutput) {
      onOutput(text, stream);
    }
  };
  // Decoded as a stream: a character split between two pieces stays whole
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', collect('stdout'));
  child.stderr.on('data', collect('stderr'));
  const done = new Promise((resolve, reject) => {
    child.once('error', error => {
      reject(new Error(`${label} נכשל.\n${error.code === 'ENOENT' ? 'PHP לא נמצא' : error.message}`));
    });
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve(output);
        return;
      }
      const error = new Error(`${label} נכשל.\n${outputTail(output) || (signal ? `נעצר (${signal})` : `קוד יציאה ${code}`)}`);
      error.signal = signal;
      error.output = output;
      reject(error);
    });
  });
  return { child, done };
}

// Run a maintenance script to its end (see startMaintenance)
function runMaintenance(script, args, options) {
  return startMaintenance(script, args, options).done;
}

// ---------------------------------------------------------------------------
// Upgrading an installed wiki
//
// When the app moves to a newer MediaWiki (DOWNLOADS.mediawiki in versions.js),
// a wiki installed with an older one is upgraded in place: the new MediaWiki is
// prepared next to the old one, the wiki's own files are carried over, the
// trees are swapped by renaming, and update.php brings the database schema up
// to date. Never the other way round: a newer wiki is never downgraded.
//
// What belongs to the wiki, and is kept: LocalSettings.php, the images folder
// (uploads) and the database. Everything else in the MediaWiki folder is code
// and comes from the new release, including the extensions and skins bundled
// with it; the cache folder is dropped and rebuilt by MediaWiki.
//
// Nothing is lost if the app dies, or update.php fails, at any point: the old
// tree stays whole (images are carried over as hard links, or copies where the
// file system has none), and the database is copied before update.php may
// change it. A journal (mediawiki-upgrade.json) records the phase:
//
//   prepare  the new tree and the database copy are being made; the wiki is
//            untouched                      -> undo: delete them
//   swap     mediawiki -> mediawiki.upgrade-old, mediawiki.upgrade-new -> mediawiki
//                                           -> undo: put the old tree back
//   update   update.php runs on the database
//                                           -> undo: also restore the database copy
//   cleanup  update.php succeeded           -> finish: delete the old tree and the copy
//
// An interrupted upgrade is finished (cleanup) or undone (any other phase) the
// next time the app starts, and before servers are started or set up.
// Each step of the undo can be repeated, so a crash during it is harmless.
// ---------------------------------------------------------------------------

const UPGRADE_PHASES = ['prepare', 'swap', 'update', 'cleanup'];
// update.php reports every step; its output is far larger than execFile's 1 MB default
const UPDATE_OUTPUT_LIMIT = 64 * 1024 * 1024;

// True while this process upgrades, so its own journal is not taken for an interrupted one
let upgrading = false;

// The journal in `file` (the upgrade's, or the settings update's: see
// syncWikiSettings), or null when there is none. `what` names the operation in
// the message about a damaged one.
function readJournal(file, phases, what) {
  let journal = null;
  try {
    journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
  }
  if (!journal || !phases.includes(journal.phase)) {
    // Written atomically, so this is damage from outside: guessing the phase
    // could pair the old code with the new database or the other way round
    throw new Error(
      `קובץ המצב של ${what} פגום (${file}), ולכן לא ניתן להשלים או לבטל את ${what}. ` +
      'אין להפעיל את הוויקי לפני שהקבצים בתיקיית הנתונים ייבדקו'
    );
  }
  return journal;
}

// Written to a temporary file, flushed to disk and renamed into place, so it
// is never read half-written.
async function writeJournal(file, journal) {
  const temporary = `${file}.tmp`;
  const fd = fs.openSync(temporary, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(journal, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  await retryWhileLocked(file, () => fs.renameSync(temporary, file));
}

async function removeJournal(file) {
  await removePath(`${file}.tmp`);
  await removePath(file);
}

function readUpgradeJournal() {
  return readJournal(getPaths().upgradeJournal, UPGRADE_PHASES, 'שדרוג MediaWiki');
}

function writeUpgradeJournal(journal) {
  return writeJournal(getPaths().upgradeJournal, journal);
}

function removeUpgradeJournal() {
  return removeJournal(getPaths().upgradeJournal);
}

function renameInPlace(from, to) {
  return retryWhileLocked(to, () => fs.renameSync(from, to));
}

// The database folder may only be replaced while no server uses it. `before`
// says which copy, e.g. 'מלפני השדרוג'.
function assertDatabaseStopped(before) {
  if (mysqlProcess || startingServers.has('mysql') || readRunState().mysql) {
    throw new Error(`שרת מסד הנתונים עדיין פועל, ולכן לא ניתן לשחזר את מסד הנתונים ${before}. יש לסגור את האפליקציה ולפתוח אותה שוב`);
  }
}

// Put a database copy taken by backupDatabase() back in place.
async function restoreDatabaseBackup(backup = getPaths().dbBackup, before = 'מלפני השדרוג') {
  const { dbDataDir } = getPaths();
  if (!fs.existsSync(backup)) {
    return; // already restored
  }
  assertDatabaseStopped(before);
  await removePath(dbDataDir);
  await renameInPlace(backup, dbDataDir);
}

// Stop a database server a crashed earlier run left behind: it would keep
// changing the files a copy is taken of. The app starts this clean-up without
// waiting for it, so it is done (again) before anything is copied. `refusal`
// says what cannot be done while it runs.
async function stopLeftoverDatabase(refusal) {
  await cleanupStaleProcesses();
  if (readRunState().mysql) {
    throw new Error(`שרת מסד נתונים מהפעלה קודמת של האפליקציה עדיין פועל ולא ניתן לעצור אותו, ולכן ${refusal}. יש לסגור את האפליקציה ולפתוח אותה שוב`);
  }
}

// Put the old MediaWiki tree back, wherever the swap stopped.
async function restoreOldMediaWiki() {
  const { mediaWikiPath, mediaWikiOld, mediaWikiNew } = getPaths();
  if (fs.existsSync(mediaWikiOld)) {
    // Whatever is in its place now is (part of) the new tree
    await removePath(mediaWikiPath);
    await renameInPlace(mediaWikiOld, mediaWikiPath);
  }
  await removePath(mediaWikiNew);
  await removePath(`${mediaWikiNew}.partial`);
}

async function rollBackUpgrade(phase) {
  const { dbBackup } = getPaths();
  if (phase === 'update') {
    await restoreDatabaseBackup();
  }
  await restoreOldMediaWiki();
  await removePath(dbBackup);
  await removePath(`${dbBackup}.partial`);
  await removeUpgradeJournal();
}

async function finishUpgrade() {
  const { mediaWikiOld, dbBackup } = getPaths();
  await removePath(mediaWikiOld);
  await removePath(dbBackup);
  await removeUpgradeJournal();
}

// Finish or undo an upgrade that was cut off (the app crashed or was killed).
// Returns null when there was none, otherwise { from, to, completed }:
// completed is true when the upgrade had succeeded and only its clean-up was
// left, false when the wiki was returned to `from`.
async function recoverInterruptedUpgrade() {
  if (upgrading || isDevMode()) {
    return null;
  }
  const journal = readUpgradeJournal();
  if (!journal) {
    return null;
  }
  const { from, to, phase } = journal;
  if (phase === 'cleanup') {
    console.log(`Finishing the interrupted upgrade of MediaWiki ${from} to ${to}`);
    await finishUpgrade();
    return { from, to, completed: true };
  }
  console.log(`Undoing the interrupted upgrade of MediaWiki ${from} to ${to} (phase ${phase})`);
  if (phase === 'update') {
    // The database server the upgrade started may have outlived the app
    await cleanupStaleProcesses();
  }
  await rollBackUpgrade(phase);
  return { from, to, completed: false };
}

function checkUpgradeVersions(from, to) {
  const current = numericVersion(from);
  if (!current) {
    throw new Error('לא ניתן לזהות את גרסת MediaWiki המותקנת, ולכן אי אפשר לשדרג אותה');
  }
  const difference = systemTools.compareVersions(current, numericVersion(to));
  if (difference === 0) {
    throw new Error(`MediaWiki כבר בגרסה ${from}`);
  }
  if (difference > 0) {
    throw new Error(`MediaWiki המותקן (גרסה ${from}) חדש יותר מהגרסה שהאפליקציה מתקינה (${to}). שדרוג לאחור אינו נתמך`);
  }
}

// Extensions and skins LocalSettings.php loads: wfLoadExtension( 'Name' ),
// wfLoadSkins( [ 'A', 'B' ] ) and so on. Lines that are commented out are skipped.
function loadedExtensions(localSettingsSource) {
  const source = localSettingsSource.replace(/^\s*(?:#|\/\/).*$/gm, '');
  const found = [];
  for (const match of source.matchAll(/\bwfLoad(Extension|Skin)s?\s*\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")/g)) {
    const folder = match[1] === 'Skin' ? 'skins' : 'extensions';
    for (const name of match[2].matchAll(/'([^']+)'|"([^"]+)"/g)) {
      found.push({ folder, name: name[1] || name[2] });
    }
  }
  return found;
}

// Refuse a new tree the wiki cannot run on, before anything is swapped.
function checkNewMediaWiki(newDir, from, php, localSettingsSource) {
  const version = readMediaWikiVersion(newDir);
  if (!numericVersion(version) || !fs.existsSync(path.join(newDir, 'maintenance', 'update.php'))) {
    throw new Error('הקבצים שהורדו אינם התקנת MediaWiki שלמה');
  }
  if (systemTools.compareVersions(numericVersion(version), numericVersion(from)) <= 0) {
    throw new Error(`הגרסה שהורדה (${version}) אינה חדשה מהגרסה המותקנת (${from}). שדרוג לאחור אינו נתמך`);
  }
  const minPhp = systemTools.readMediaWikiMinPhp(newDir);
  if (minPhp && php.version && systemTools.compareVersions(php.version, minPhp) < 0) {
    throw new Error(`MediaWiki ${version} דורש PHP ${minPhp} ומעלה, וגרסת ה-PHP שבשימוש היא ${php.version}`);
  }
  const missing = loadedExtensions(localSettingsSource).filter(({ folder, name }) =>
    !fs.existsSync(path.join(newDir, folder, name, folder === 'skins' ? 'skin.json' : 'extension.json')));
  if (missing.length > 0) {
    throw new Error(
      `LocalSettings.php טוען הרחבות או עיצובים שאינם כלולים ב-MediaWiki ${version}: ` +
      `${missing.map(({ name }) => name).join(', ')}. יש להסיר את הטעינה שלהם מ-LocalSettings.php ולנסות שוב`
    );
  }
  return version;
}

// Copy a folder tree with hard links where possible: no extra disk space, and
// the original stays whole. MediaWiki never rewrites an uploaded file in
// place, so the two trees cannot change each other.
function linkOrCopyTree(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      linkOrCopyTree(from, to);
    } else if (entry.isFile()) {
      try {
        fs.linkSync(from, to);
      } catch (error) {
        fs.copyFileSync(from, to);
      }
    } else {
      fs.cpSync(from, to, { verbatimSymlinks: true });
    }
  }
}

// The wiki's own files, from the old tree into the new one.
async function carryOverWikiFiles(oldDir, newDir) {
  fs.copyFileSync(path.join(oldDir, 'LocalSettings.php'), path.join(newDir, 'LocalSettings.php'));
  // The release's images folder holds only placeholders (README, .htaccess)
  const images = path.join(newDir, 'images');
  await removePath(images);
  if (fs.existsSync(path.join(oldDir, 'images'))) {
    linkOrCopyTree(path.join(oldDir, 'images'), images);
  } else {
    fs.mkdirSync(images);
  }
  fs.mkdirSync(path.join(newDir, 'cache'), { recursive: true });
}

// Copy the database folder to `backup` (no server may be using it). Made under
// a temporary name, so an interrupted copy is never taken for a whole one.
async function backupDatabase(backup = getPaths().dbBackup) {
  const { dbDataDir } = getPaths();
  const partial = `${backup}.partial`;
  await removePath(partial);
  await removePath(backup);
  fs.cpSync(dbDataDir, partial, { recursive: true });
  await renameInPlace(partial, backup);
}

// Run MediaWiki's schema update on the wiki's database. The database server
// runs only for this, and is stopped again afterwards.
async function runSchemaUpdate(php) {
  const { mediaWikiPath } = getPaths();
  const runner = path.join(mediaWikiPath, 'maintenance', 'run.php');
  // maintenance/run.php exists since MediaWiki 1.40; update.php runs by itself before that
  const script = fs.existsSync(runner) ? [runner, 'update'] : [path.join(mediaWikiPath, 'maintenance', 'update.php')];
  const mysqlWasRunning = mysqlProcess !== null;
  await startMysql();
  try {
    const output = await run(php.exe, phpArgs(php, [...script, '--quick']), {
      cwd: mediaWikiPath,
      // LocalSettings.php takes the database port from here
      env: { ...process.env, [DB_PORT_ENV]: String(mysqlPort) },
      maxBuffer: UPDATE_OUTPUT_LIMIT
    });
    console.log(`update.php: ${output}`);
  } catch (error) {
    const output = `${error.stdout || ''}\n${error.stderr || ''}`;
    // The end of its output, without the backtrace of an exception, which
    // would push out the message itself
    const details = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .filter(line => !/^(#\d+ |Backtrace:$)/.test(line)).slice(-6).join('\n');
    throw new Error(`עדכון מסד הנתונים של MediaWiki (update.php) נכשל.\n${error.code === 'ENOENT' ? 'PHP לא נמצא' : details || `קוד יציאה ${error.code}`}`);
  } finally {
    // A failure to stop is not swallowed: the database copy must not be put
    // back under a running server
    if (!mysqlWasRunning) {
      try {
        await stopMysql();
      } finally {
        writeRunState();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Updating the app's settings of an installed wiki
//
// The app's settings file (wiki-settings.js) is brought up to date at every
// start. When its content changed since the last successful schema update (in
// practice: a new version of the app or of MediaWiki), update.php runs, since
// an extension the app enables may add tables.
//
// If that update fails, the wiki is not left unusable: it is put back as it
// was before the attempt - the database, the previous settings file and its
// schema stamp, and LocalSettings.php - and started like that. The failure is
// recorded (wiki-settings' SCHEMA_FAILURE_FILE), and while it is,
// synchronisation with the site is blocked (getStatus().syncBlocked): the
// sync features expect the wiki to run with the app's current settings.
//
// To be able to go back, the database is copied (database.settings-backup)
// while no server uses it, before the database server is started, and the
// previous files are kept in a journal (wiki-settings-update.json), written
// like the upgrade's. Its phases:
//
//   prepare  the database is being copied; nothing is changed yet
//                                       -> undo: delete the copy
//   update   the new settings are written and update.php runs
//                                       -> undo: restore the database copy and
//                                          the previous files, record a failure
//   restore  update.php failed (the journal holds its error) -> undo, the same
//   cleanup  the update succeeded       -> finish: delete the copy, clear the
//                                          recorded failure
//
// An update cut off by a crash is undone (or finished) the next time servers
// are started, set up or upgraded, and when the app starts. An update cut off
// by a crash counts as failed, so it is not tried again on its own each time
// the app is opened (see below). Each step can be repeated.
//
// When it is tried again: only for settings whose content differs from the one
// that failed (a new version of the app or of MediaWiki), or when the user
// asks for it (retrySettingsUpdate). An update that fails the same way every
// time would otherwise cost a copy of the database and a failed run at every
// start.
// ---------------------------------------------------------------------------

const SETTINGS_PHASES = ['prepare', 'update', 'restore', 'cleanup'];

// True while this process updates the settings, so its own journal is not
// taken for an interrupted one
let updatingSettings = false;

const SETTINGS_UPDATE_FAILED = 'עדכון ההגדרות וההרחבות של הוויקי (update.php) נכשל, והוויקי הוחזר למצבו הקודם. ' +
  'הסנכרון עם אתר המכלול חסום עד שהעדכון יצליח';
const SETTINGS_UPDATE_UNFINISHED = 'עדכון ההגדרות של הוויקי לא הושלם, והוויקי לא יופעל עד שיוחזר למצבו הקודם. ' +
  'הסנכרון עם אתר המכלול חסום עד שהעדכון יצליח';
const SETTINGS_UPDATE_INTERRUPTED = 'העדכון הופסק באמצע: האפליקציה נסגרה או קרסה בזמן שרץ';

function readSettingsJournal() {
  return readJournal(getPaths().settingsJournal, SETTINGS_PHASES, 'עדכון ההגדרות של הוויקי');
}

// What getStatus() reports as syncBlocked.
function syncBlock() {
  const { mediaWikiPath, localSettings, settingsJournal } = getPaths();
  if (!fs.existsSync(localSettings) && !fs.existsSync(settingsJournal)) {
    return null;
  }
  if (fs.existsSync(settingsJournal)) {
    // Under way, or cut off and not yet undone
    return { reason: 'settings-update-unfinished', since: null, message: SETTINGS_UPDATE_UNFINISHED, details: null };
  }
  const failure = wikiSettings.readSchemaFailure(mediaWikiPath);
  if (!failure) {
    return null;
  }
  return {
    reason: 'settings-update-failed',
    since: failure.since || null,
    message: SETTINGS_UPDATE_FAILED,
    details: failure.error || null
  };
}

// Put the wiki back as the journal recorded it, and record the failure
// (`error`, a message) unless there is none to record (a copy cut off before
// anything was changed). Then remove the copy and the journal.
async function rollBackSettingsUpdate(journal, error) {
  const { mediaWikiPath, settingsDbBackup, settingsJournal } = getPaths();
  if (journal.phase !== 'prepare') {
    // The database first: until it is back, the journal (and so the next
    // start) still knows the files have to follow
    await restoreDatabaseBackup(settingsDbBackup, 'מלפני עדכון ההגדרות');
    wikiSettings.restoreFiles(mediaWikiPath, journal.previous);
  }
  if (error) {
    wikiSettings.writeSchemaFailure(mediaWikiPath, journal.settings, error);
  }
  await removePath(settingsDbBackup);
  await removePath(`${settingsDbBackup}.partial`);
  await removeJournal(settingsJournal);
}

async function finishSettingsUpdate() {
  const { mediaWikiPath, settingsDbBackup, settingsJournal } = getPaths();
  await removePath(settingsDbBackup);
  wikiSettings.clearSchemaFailure(mediaWikiPath);
  await removeJournal(settingsJournal);
}

// Finish or undo an update of the settings that was cut off (the app crashed
// or was killed, or its restore failed). Returns null when there was none,
// otherwise { completed }: true when the update had succeeded and only its
// clean-up was left, false when the wiki was returned to its previous state.
async function recoverInterruptedSettingsUpdate() {
  if (updatingSettings || isDevMode()) {
    return null;
  }
  const journal = readSettingsJournal();
  if (!journal) {
    return null;
  }
  if (journal.phase === 'cleanup') {
    console.log('Finishing the interrupted update of the wiki settings');
    await finishSettingsUpdate();
    return { completed: true };
  }
  console.log(`Undoing the interrupted update of the wiki settings (phase ${journal.phase})`);
  if (journal.phase !== 'prepare') {
    // The database server of the update: left by a crashed run, or still
    // running in this one after its restore failed
    if (mysqlProcess && !phpProcess) {
      await stopMysql();
      writeRunState();
    }
    await cleanupStaleProcesses();
  }
  const error = journal.phase === 'restore' ? journal.error || SETTINGS_UPDATE_INTERRUPTED
    : journal.phase === 'update' ? SETTINGS_UPDATE_INTERRUPTED : null;
  await rollBackSettingsUpdate(journal, error);
  return { completed: false };
}

// Let the next start try the update again, also for settings whose update
// already failed. Changes nothing else; the wiki keeps running meanwhile.
function retrySettingsUpdate() {
  const { mediaWikiPath, localSettings } = getPaths();
  if (!fs.existsSync(localSettings)) {
    throw new Error('MediaWiki עדיין לא הותקן');
  }
  wikiSettings.clearSchemaFailure(mediaWikiPath);
}

// Bring the app's settings of the installed wiki up to date, and start the
// database server (startServers then starts PHP). Throws only when the wiki
// must not be started: the database server cannot start, PHP is missing, or a
// failed update could not be undone.
async function syncWikiSettings() {
  const { mediaWikiPath } = getPaths();
  const { hash, schemaUpToDate } = wikiSettings.planSettings(mediaWikiPath);
  const failure = wikiSettings.readSchemaFailure(mediaWikiPath);

  if (schemaUpToDate) {
    // E.g. a failure of other settings, and the app went back to these
    wikiSettings.clearSchemaFailure(mediaWikiPath);
  }
  if (schemaUpToDate || (failure && failure.settings === hash)) {
    await startMysql();
    if (schemaUpToDate) {
      wikiSettings.writeSettings(mediaWikiPath);
    } else {
      // The wiki keeps running as it was put back after the failure
      console.log('The update of the wiki settings failed before for these settings; not trying again');
    }
    return;
  }

  // Missing programs are reported as such, not as a failed update; the
  // database server first (PHP is looked for once it runs, below)
  requireDatabase();
  // Nothing may write to the database while it is copied
  if (mysqlProcess) {
    await stopMysql();
    writeRunState();
  }
  await stopLeftoverDatabase('לא ניתן לעדכן את הגדרות הוויקי');

  const { settingsDbBackup, settingsJournal } = getPaths();
  let journal = { settings: hash, phase: null, previous: wikiSettings.previousFiles(mediaWikiPath) };
  // The phase advances only once its journal is on disk: a failed write is
  // undone as the phase before it, which is what the journal still says
  const enter = async (phase, extra = {}) => {
    const next = { ...journal, ...extra, phase };
    await writeJournal(settingsJournal, next);
    journal = next;
  };

  updatingSettings = true;
  try {
    try {
      await enter('prepare');
      console.log('The extensions or settings changed: copying the database before update.php...');
      await backupDatabase(settingsDbBackup);
    } catch (error) {
      // Nothing was changed: the wiki starts as it was, without the new settings
      console.error(`Could not prepare the update of the wiki settings: ${error.message}`);
      if (journal.phase === null) {
        wikiSettings.writeSchemaFailure(mediaWikiPath, hash, error.message);
      } else {
        await rollBackSettingsUpdate(journal, error.message);
      }
      await startMysql();
      return;
    }

    let php;
    try {
      await startMysql();
      php = requirePhp();
    } catch (error) {
      // The wiki cannot start at all; that is not a failure of the update
      await rollBackSettingsUpdate(journal, null).catch(cleanupError =>
        console.error(`Could not remove the database copy: ${cleanupError.message}`));
      throw error;
    }

    try {
      await enter('update');
      wikiSettings.writeSettings(mediaWikiPath);
      console.log('Running update.php...');
      await runSchemaUpdate(php);
      wikiSettings.writeSchemaStamp(mediaWikiPath, hash);
      await enter('cleanup');
    } catch (error) {
      console.error(`The update of the wiki settings failed in phase ${journal.phase}: ${error.message}`);
      await restoreAfterFailedUpdate(journal, error, enter);
      // The wiki starts as it was before the update
      await startMysql();
      return;
    }
  } finally {
    updatingSettings = false;
  }

  // The wiki runs on the new settings; what is left is removing the copy,
  // which the next start completes if it fails here
  try {
    await finishSettingsUpdate();
  } catch (error) {
    console.error(`Could not remove the copy of the database: ${error.message}`);
  }
  console.log('The wiki settings are up to date');
}

// Undo a failed update: stop the database server, put back the copy and the
// previous files, and record the failure. Throws, with the update's error and
// why the restore did not finish, when the wiki is not back in one piece; the
// journal is then kept, so the next start finishes the restore.
async function restoreAfterFailedUpdate(journal, error, enter) {
  try {
    if (journal.phase === 'update') {
      // So that a restore cut off by a crash still records this error
      await enter('restore', { error: error.message }).catch(journalError =>
        console.error(`Could not record the failure in the journal: ${journalError.message}`));
    }
    // The database folder can only be replaced with no server using it
    await stopMysql();
    writeRunState();
    await rollBackSettingsUpdate(journal, error.message);
  } catch (restoreError) {
    console.error(`Could not undo the update of the wiki settings: ${restoreError.message}`);
    error.message = `${error.message}\nהחזרת הוויקי למצבו שלפני עדכון ההגדרות לא הושלמה (${restoreError.message}). ` +
      'היא תושלם בהפעלה הבאה של השרתים, ועד אז הוויקי לא יופעל.';
    throw error;
  }
}

// Upgrade the installed wiki of an older branch to the newest release of the
// branch of versions.js. The servers must be stopped. Throws a Hebrew message
// when the upgrade is refused or fails; the wiki is then left as it was.
async function upgradeMediaWiki() {
  const paths = getPaths();
  if (!fs.existsSync(paths.localSettings)) {
    throw new Error('MediaWiki עדיין לא הותקן');
  }
  const running = isDevMode() ? devServer !== null : phpProcess !== null || mysqlProcess !== null || startingServers.size > 0;
  if (running) {
    throw new Error('יש לעצור את השרתים לפני שדרוג MediaWiki');
  }
  // Not while a download writes into the tree that is about to move
  if (extensionDownload) {
    await extensionDownload;
  }
  await recoverInterruptedUpgrade();
  // The tree that is carried over must hold the settings the database matches
  await recoverInterruptedSettingsUpdate();
  const from = readMediaWikiVersion(paths.mediaWikiPath);
  // A wiki of this branch keeps its patch release (see versions.js); refused
  // before anything is asked of the network or written to the journal
  if (numericVersion(from) && numericVersion(from).startsWith(`${MEDIAWIKI_BRANCH}.`)) {
    // Up to date, or newer than any release known: said as such
    const newest = mediaWikiDownloadVersion();
    if (systemTools.compareVersions(numericVersion(from), newest) >= 0) {
      checkUpgradeVersions(from, newest);
    }
    throw new Error(`MediaWiki ${from} כבר מהענף ${MEDIAWIKI_BRANCH}, ורק מעבר לענף חדש משדרג ויקי מותקן`);
  }
  // Asked only when there is an upgrade to make
  const download = numericVersion(from) && isOlderBranch(from) && !isDevMode()
    ? await mediaWikiDownload()
    : { version: mediaWikiDownloadVersion(), urls: DOWNLOADS.mediawiki.urls };
  let to = download.version;
  checkUpgradeVersions(from, to);

  if (isDevMode()) {
    console.log(`DEV MODE: Simulating the upgrade of MediaWiki ${from} to ${to}`);
    fs.mkdirSync(path.join(paths.mediaWikiPath, 'includes'), { recursive: true });
    fs.writeFileSync(path.join(paths.mediaWikiPath, 'includes', 'Defines.php'), `<?php\ndefine( 'MW_VERSION', '${to}' );\n`);
    return true;
  }

  const php = requirePhp();
  requireDatabase();
  await stopLeftoverDatabase('לא ניתן לשדרג את MediaWiki');
  const localSettingsSource = fs.readFileSync(paths.localSettings, 'utf8');

  upgrading = true;
  let phase = 'prepare';
  // The phase advances only once its journal is on disk: a failed write is
  // undone as the phase before it, which is what the journal still says
  const enter = async next => {
    await writeUpgradeJournal({ from, to, phase: next });
    phase = next;
  };
  try {
    try {
      await enter('prepare');
      console.log(`Upgrading MediaWiki ${from} to ${to}: downloading...`);
      await downloadAndExtract(download.urls, paths.mediaWikiNew, { stripRootFolder: true });
      checkNewMediaWiki(paths.mediaWikiNew, from, php, localSettingsSource);
      // The pinned release, when the newest one could not be downloaded
      to = readMediaWikiVersion(paths.mediaWikiNew);
      await carryOverWikiFiles(paths.mediaWikiPath, paths.mediaWikiNew);
      // Of the new branch; without them the wiki is upgraded all the same
      await ensureDownloadedExtensions(paths.mediaWikiNew, { from: paths.mediaWikiPath });
      // The app's settings as they are for the new release; update.php then
      // also creates what the extensions enabled there need
      const settings = wikiSettings.writeSettings(paths.mediaWikiNew);
      await backupDatabase();

      await enter('swap');
      await renameInPlace(paths.mediaWikiPath, paths.mediaWikiOld);
      await renameInPlace(paths.mediaWikiNew, paths.mediaWikiPath);

      await enter('update');
      console.log('Running update.php...');
      await runSchemaUpdate(php);
      wikiSettings.writeSchemaStamp(paths.mediaWikiPath, settings.hash);

      await enter('cleanup');
    } catch (error) {
      console.error(`Upgrade of MediaWiki failed in phase ${phase}: ${error.message}`);
      try {
        await rollBackUpgrade(phase);
        error.message += `\nהוויקי נשאר בגרסה ${from}.`;
      } catch (rollbackError) {
        // The journal is kept, so the next start of the app tries again
        console.error(`Could not undo the upgrade: ${rollbackError.message}`);
        error.message += `\nהחזרת הוויקי לגרסה ${from} לא הושלמה (${rollbackError.message}). היא תושלם בהפעלה הבאה של האפליקציה.`;
      }
      throw error;
    }
  } finally {
    upgrading = false;
  }

  // The wiki already runs the new version; what is left is removing the old
  // one, which the next start completes if it fails here
  try {
    await finishUpgrade();
  } catch (error) {
    console.error(`Could not remove the files of MediaWiki ${from}: ${error.message}`);
  }
  console.log(`MediaWiki upgraded from ${from} to ${to}`);
  return true;
}

module.exports = {
  setDataPath,
  setFetch,
  setUserAgent,
  dbServerArgs,
  bufferPoolSizeMb,
  getPaths,
  getStatus,
  events,
  checkAdminCredentials,
  WIKI_LANGUAGE,
  cleanupStaleProcesses,
  isDevMode,
  removeDevStandIns,
  validateConfig,
  buildDatabaseSetupQueries,
  patchLocalSettings,
  downloadServers,
  installMediaWiki,
  upgradeMediaWiki,
  checkMediaWikiRelease: latestMediaWikiRelease,
  recoverInterruptedUpgrade,
  recoverInterruptedSettingsUpdate,
  retrySettingsUpdate,
  startServers,
  stopServers,
  updatePhp,
  updateDownloadedExtensions,
  startMaintenance,
  runMaintenance,
  beforeStop,
  afterStop,
  terminate,
  // Building blocks, exported for the tests only
  _internal: {
    configurePhpIni,
    enableOpcacheInPhpIni,
    applyPerformanceSettings,
    phpServerSettingArgs,
    PHP_SERVER_SETTINGS,
    PERFORMANCE_MARKER,
    downloadPhp,
    readPhpReleases,
    latestPhpRelease,
    newestMediaWikiInListing,
    latestMediaWikiRelease,
    setUserAgent,
    recoverFromFailedPhp,
    setPhpCheck,
    removeOlderPhp,
    downloadAndExtract,
    extractTarGz,
    downloadFile,
    TAR_MAX_PACKED,
    copyMediaWiki,
    lockRetry,
    identifyProcess,
    mysqlAdminShutdown,
    createDatabase,
    loadedExtensions,
    ensureDownloadedExtensions,
    meetsRequirement,
    EXTENSION_STAMP_FILE
  }
};
