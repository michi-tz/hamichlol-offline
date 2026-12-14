// Reading the local wiki, for the sync modules: SQL through MediaWiki's
// sql.php (which knows the database, its port and its table prefix), and the
// local wiki's own action API (api.php), which the PHP server serves on
// 127.0.0.1.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const serverManager = require('../server-manager');

// Run `statements` (SQL, one per line, with /*_*/ for the table prefix) with
// sql.php --json, through `runScript(script, args, options)` (by default
// serverManager.runMaintenance; background.js passes its own, which it can
// stop). sql.php adds the prefix only to statements read from a file: they
// are written to a file of their own in the data folder, so that two callers
// never share one. Resolves with sql.php's whole output: what a script's run
// resolves with is only the end of it (the last 64 KiB), which a long result
// would not fit in.
async function runSql(statements, { runScript = (script, args, options) => serverManager.runMaintenance(script, args, { label: `${script}.php`, ...options }) } = {}) {
  const file = path.join(serverManager.getPaths().dataPath, `sync-statements-${crypto.randomBytes(6).toString('hex')}.sql`);
  fs.writeFileSync(file, `${statements.join('\n')}\n`);
  const pieces = [];
  try {
    // Its standard output only: a warning on the other could fall inside the JSON
    await runScript('sql', ['--json', file], { onOutput: (text, stream) => stream !== 'stderr' && pieces.push(text) });
    return pieces.join('');
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// The rows of the one SELECT whose result sql.php --json printed: every value
// a string (or null), as the database client gives them. Whatever PHP printed
// before the JSON (a warning, a notice) is skipped.
function parseRows(output) {
  const start = String(output).search(/^\[/m);
  if (start === -1) {
    throw new Error(`תשובה לא צפויה מ-sql.php: ${String(output).trim().slice(-300)}`);
  }
  const text = output.slice(start);
  try {
    return JSON.parse(text.slice(0, text.lastIndexOf(']') + 1));
  } catch (error) {
    throw new Error(`תשובה לא צפויה מ-sql.php: ${error.message}`);
  }
}

// A string of the database as SQL takes it, whatever it holds: a hexadecimal
// literal (see background.touchStatements)
function sqlString(text) {
  return `X'${Buffer.from(String(text), 'utf8').toString('hex')}'`;
}

// A column read as HEX(...), back to its text
function fromHex(hex) {
  return hex === null || hex === undefined ? null : Buffer.from(hex, 'hex').toString('utf8');
}

// MediaWiki's timestamp (20261120100000) as the export writes it
// (2026-11-20T10:00:00Z); null stays null
function isoTimestamp(timestamp) {
  const match = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(String(timestamp || ''));
  return match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z` : null;
}

// Call the local wiki's action API with `params` (GET). The servers must run.
async function api(params) {
  const { running, phpPort } = serverManager.getStatus();
  if (!running || !phpPort) {
    throw new Error('השרתים המקומיים אינם פועלים');
  }
  const query = new URLSearchParams({ format: 'json', formatversion: '2', errorformat: 'plaintext', ...params });
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${phpPort}/api.php?${query}`);
  } catch (error) {
    throw new Error(`הוויקי המקומי אינו עונה: ${error.message}`);
  }
  let json;
  try {
    json = await response.json();
  } catch (error) {
    throw new Error(`תשובה לא צפויה מהוויקי המקומי (קוד ${response.status})`);
  }
  const errors = json.errors || (json.error ? [json.error] : []);
  if (errors.length > 0) {
    throw new Error(`הוויקי המקומי החזיר שגיאה: ${errors[0].text || errors[0].info || errors[0].code}`);
  }
  return json;
}

// The same, sent as a form (POST): for a text too long for an address
async function apiPost(params) {
  const { running, phpPort } = serverManager.getStatus();
  if (!running || !phpPort) {
    throw new Error('השרתים המקומיים אינם פועלים');
  }
  const body = new URLSearchParams({ format: 'json', formatversion: '2', errorformat: 'plaintext', ...params });
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${phpPort}/api.php`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
    });
  } catch (error) {
    throw new Error(`הוויקי המקומי אינו עונה: ${error.message}`);
  }
  let json;
  try {
    json = await response.json();
  } catch (error) {
    throw new Error(`תשובה לא צפויה מהוויקי המקומי (קוד ${response.status})`);
  }
  const errors = json.errors || (json.error ? [json.error] : []);
  if (errors.length > 0) {
    throw new Error(`הוויקי המקומי החזיר שגיאה: ${errors[0].text || errors[0].info || errors[0].code}`);
  }
  return json;
}

// What saving `text` as page `title` would store: MediaWiki's pre-save
// transform (signatures, subst:, the pipe trick, trailing blanks at the end)
async function preSaveText(title, text) {
  // The title's own content model (ApiParse takes it from the title)
  const { parse } = await apiPost({ action: 'parse', onlypst: '1', title, text });
  if (!parse || typeof parse.text !== 'string') {
    throw new Error('הוויקי המקומי לא החזיר את הטקסט כפי שיישמר');
  }
  return parse.text;
}

// The names of the local wiki's namespaces, by number ('' for the main one).
// The local wiki is set up with the site's names (wiki-settings.js), so a
// title made of them is the title the site, and its exports, give the page.
async function namespaceNames() {
  const { query } = await api({ action: 'query', meta: 'siteinfo', siprop: 'namespaces' });
  return Object.fromEntries(Object.values(query.namespaces).map(namespace => [namespace.id, namespace.name]));
}

// The text of the local revision `revId`: { title, text, timestamp }
async function revisionText(revId) {
  const { query } = await api({ action: 'query', prop: 'revisions', revids: String(revId), rvprop: 'content|timestamp|ids', rvslots: 'main' });
  const page = query && query.pages && query.pages[0];
  const revision = page && page.revisions && page.revisions[0];
  const main = revision && revision.slots && revision.slots.main;
  if (!main || typeof main.content !== 'string') {
    const error = new Error(`הגרסה המקומית ${revId} לא נמצאה בוויקי המקומי`);
    // No such revision (badrevids), as against a text that could not be read
    error.missingRevision = Boolean(query && query.badrevids && query.badrevids[String(revId)]);
    throw error;
  }
  return { title: page.title, text: main.content, timestamp: revision.timestamp };
}

// The local wiki's own diff of the local revisions `fromRev` and `toRev`: the
// rows of its table (HTML, as MediaWiki's TableDiffFormatter writes them; the
// screen shows only what its sanitizer lets through)
async function compare(fromRev, toRev) {
  const { compare: answer } = await api({ action: 'compare', fromrev: String(fromRev), torev: String(toRev), prop: 'diff', difftype: 'table' });
  if (!answer || typeof answer.body !== 'string') {
    throw new Error('הוויקי המקומי לא החזיר השוואה בין הגרסאות');
  }
  return answer.body;
}

module.exports = { runSql, parseRows, sqlString, fromHex, isoTimestamp, api, apiPost, preSaveText, namespaceNames, revisionText, compare };
