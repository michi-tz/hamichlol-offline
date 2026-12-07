// The screen of the local edits waiting to be uploaded (outbox.html): the
// list, the diff of the edit chosen, and the upload. Everything it shows
// comes from the main process ('outbox-state'); what comes from the wiki is
// set as text, and the local wiki's diff is rebuilt from an allowlist.

const { ipcRenderer } = require('electron');

// Why an edit cannot be uploaded, in plain Hebrew (outbox.js's reasons). The
// main process gives its own text too; these are what the screen says.
const REASONS = {
  baseUnknown: 'לא ידוע על איזו גרסה של הדף באתר נעשתה העריכה, ולכן אי אפשר לבדוק אם היא דורסת שינוי של מישהו אחר',
  siteRevisionImported: 'אחרי העריכה יובאה מהאתר גרסה אחרת של הדף',
  newerImported: 'אחרי העריכה יובאה מהאתר גרסה חדשה יותר של הדף, והיא מוצגת עכשיו במקום העריכה',
  changedOnSite: 'הדף השתנה באתר מאז הגרסה שעליה נעשתה העריכה',
  existsOnSite: 'כבר יש באתר דף בשם הזה',
  deletedOnSite: 'הדף נמחק מהאתר',
  mergedOnSite: 'האתר מיזג את העריכה עם שינוי שנעשה בו בינתיים, ולכן מה שנשמר באתר אינו בדיוק העריכה. כדאי לבדוק את הדף באתר',
  pageGone: 'הדף נמחק או הועבר לשם אחר בוויקי המקומי',
  pageReplaced: 'בשם הדף יש עכשיו דף אחר בוויקי המקומי (למשל הפניה שנשארה אחרי העברה)'
};
const RESULTS = {
  sending: 'נשלחת...',
  uploaded: 'הועלתה',
  conflict: 'לא הועלתה: התנגשות',
  refused: 'לא הועלתה',
  failed: 'לא הועלתה',
  notTried: 'לא נשלחה'
};
const RESTRICTED = 'העלאה מוגבלת כרגע לדף הניסויים';

const $ = id => document.getElementById(id);
const entryList = $('entryList');
const selectAll = $('selectAll');
const uploadBtn = $('uploadBtn');

let state = null;
let selected = null;
const checked = new Set();
// The diff shown: { key, shown } (key: title and local revision)
let shownKey = null;

const formatTime = iso => {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : '';
};

const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined && text !== null) {
    node.textContent = text;
  }
  return node;
};

function reasonOf(entry) {
  const code = entry.pageState || entry.conflict;
  return REASONS[code] || entry.conflictMessage || code;
}

// Whether the user may choose `entry` for upload now
function choosable(entry) {
  return Boolean(state) && !state.blocked && !state.uploading && entry.uploadable && entry.allowed;
}

function entries() {
  return state ? state.status.entries : [];
}

// ---------------------------------------------------------------------------
// The local wiki's diff, rebuilt from an allowlist: only these elements, only
// these attributes, never a link, a script, a style or an image. Whatever
// else it holds is kept as its text.
// ---------------------------------------------------------------------------

const ALLOWED = { TR: [], TD: ['colspan', 'class', 'data-marker'], TH: ['colspan', 'class'], DIV: ['class'], SPAN: ['class'], DEL: ['class'], INS: ['class'], BR: [] };
const DROPPED = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'IMG', 'SVG', 'MATH', 'LINK', 'META', 'NOSCRIPT', 'TITLE']);

function copyAllowed(source, target) {
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      target.append(document.createTextNode(node.textContent));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || DROPPED.has(node.tagName.toUpperCase())) {
      continue;
    }
    const tag = node.tagName.toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(ALLOWED, tag)) {
      // Its text only (a link to a moved paragraph, say)
      copyAllowed(node, target);
      continue;
    }
    const copy = document.createElement(tag.toLowerCase());
    for (const name of ALLOWED[tag]) {
      const value = node.getAttribute(name);
      if (value === null) {
        continue;
      }
      if (name === 'class') {
        const classes = value.split(/\s+/).filter(item => /^(diff|diffchange)[a-z-]*$/.test(item));
        if (classes.length) {
          copy.className = classes.join(' ');
        }
      } else if (name === 'colspan') {
        if (/^[1-4]$/.test(value)) {
          copy.setAttribute('colspan', value);
        }
      } else if (name === 'data-marker' && value.length <= 2) {
        // Shown as the cell's text
        copy.textContent = value;
      }
    }
    copyAllowed(node, copy);
    target.append(copy);
  }
}

function diffTable(html) {
  // An inert document: nothing in it runs or loads
  const parsed = new DOMParser().parseFromString(`<table><tbody>${html}</tbody></table>`, 'text/html');
  const table = element('table', 'diff');
  const columns = document.createElement('colgroup');
  for (const name of ['diff-marker', 'diff-content', 'diff-marker', 'diff-content']) {
    columns.append(element('col', name));
  }
  table.append(columns);
  const head = document.createElement('thead');
  const row = document.createElement('tr');
  const before = element('th', null, 'הגרסה שעליה נעשתה העריכה');
  before.colSpan = 2;
  const after = element('th', null, 'הגרסה המקומית');
  after.colSpan = 2;
  row.append(before, after);
  head.append(row);
  const body = document.createElement('tbody');
  const source = parsed.querySelector('tbody');
  if (source) {
    copyAllowed(source, body);
  }
  table.append(head, body);
  return table;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

function render() {
  if (!state) {
    return;
  }
  const { status, blocked } = state;
  // What can no longer be chosen is no longer chosen
  for (const title of [...checked]) {
    const entry = entries().find(item => item.title === title);
    if (!entry || !choosable(entry)) {
      checked.delete(title);
    }
  }
  if (selected && !entries().some(item => item.title === selected)) {
    selected = null;
  }

  $('blockedNotice').hidden = !blocked;
  $('blockedText').textContent = blocked ? blocked.message : '';
  $('loginBtn').hidden = !(blocked && blocked.login);
  const problem = state.error || status.problem;
  $('problemNotice').hidden = !problem;
  $('problemNotice').textContent = problem || '';
  $('refreshBtn').disabled = Boolean(status.busy) || state.uploading;

  const list = entries();
  const busyText = status.busy === 'scan' ? 'מחפש עריכות...' : status.busy === 'upload' ? 'מעלה...' : '';
  const counts = list.length ? `${list.length} עריכות: ${status.pending} ממתינות, ${status.conflicts} בהתנגשות` : '';
  $('listStatus').textContent = [counts, busyText].filter(Boolean).join('. ');

  entryList.textContent = '';
  if (list.length === 0) {
    entryList.append(element('li', 'empty', status.busy === 'scan' ? 'מחפש עריכות...' : 'אין עריכות מקומיות שממתינות להעלאה'));
  }
  for (const entry of list) {
    const item = element('li', `entry${entry.title === selected ? ' selected' : ''}`);
    item.dataset.title = entry.title;
    item.tabIndex = 0;
    if (entry.uploadable && entry.allowed) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'choose';
      box.setAttribute('aria-label', `בחירת ${entry.title} להעלאה`);
      box.checked = checked.has(entry.title);
      box.disabled = !choosable(entry);
      box.addEventListener('click', event => event.stopPropagation());
      box.addEventListener('change', () => {
        if (box.checked) {
          checked.add(entry.title);
        } else {
          checked.delete(entry.title);
        }
        renderSelection();
      });
      item.append(box);
    } else {
      item.append(element('span', 'no-box'));
    }
    const body = element('div', 'body');
    body.append(element('div', 'title', entry.title));
    const meta = element('div', 'meta');
    const badge = !entry.uploadable ? element('span', 'badge conflict', 'התנגשות')
      : !entry.allowed ? element('span', 'badge restricted', 'לא ניתנת להעלאה כרגע')
        : element('span', 'badge pending', 'ממתינה');
    meta.append(badge, document.createTextNode(` · נערכה ${formatTime(entry.localTimestamp)}`));
    body.append(meta);
    if (entry.summary) {
      body.append(element('div', 'summary', `תקציר: ${entry.summary}`));
    }
    if (!entry.uploadable) {
      body.append(element('div', 'line conflict', reasonOf(entry)));
    } else if (!entry.allowed) {
      body.append(element('div', 'line muted', RESTRICTED));
    }
    if (entry.lastError) {
      body.append(element('div', 'line error', `הניסיון האחרון נכשל: ${entry.lastError.message}`));
    }
    const result = state.results && state.results[entry.title];
    if (result) {
      body.append(element('div', `line result-${result.result}`, describeResult(result)));
    }
    item.append(body);
    item.addEventListener('click', () => choose(entry.title));
    item.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose(entry.title);
      }
    });
    entryList.append(item);
  }
  renderResults();
  renderSelection();
  renderDetail();
}

function describeResult(result) {
  const label = RESULTS[result.result] || result.result;
  const reason = result.result === 'conflict' ? (REASONS[result.reason] || result.message) : result.message;
  return reason && result.result !== 'uploaded' && result.result !== 'sending' ? `${label}: ${reason}` : label;
}

function renderResults() {
  const results = state.results ? Object.values(state.results) : [];
  $('results').hidden = results.length === 0;
  $('resultsTitle').textContent = state.uploading ? 'מעלה...' : 'ההעלאה האחרונה';
  const list = $('resultList');
  list.textContent = '';
  for (const result of results) {
    const item = element('li', `result-${result.result}`);
    item.append(element('strong', null, result.title), document.createTextNode(` – ${describeResult(result)}`));
    list.append(item);
  }
}

function renderSelection() {
  const available = entries().filter(choosable);
  selectAll.disabled = available.length === 0;
  selectAll.checked = available.length > 0 && available.every(entry => checked.has(entry.title));
  selectAll.indeterminate = checked.size > 0 && !selectAll.checked;
  uploadBtn.disabled = checked.size === 0 || !state || Boolean(state.blocked) || state.uploading;
  $('selectionCount').textContent = checked.size ? `נבחרו ${checked.size}` : '';
}

function choose(title) {
  selected = title;
  render();
}

function renderDetail() {
  const entry = entries().find(item => item.title === selected);
  $('detailHead').hidden = !entry;
  if (!entry) {
    if (shownKey !== null) {
      shownKey = null;
      const body = $('detailBody');
      body.textContent = '';
      body.append(element('div', 'placeholder', 'בחרו עריכה מהרשימה כדי לראות מה השתנה בה'));
    }
    return;
  }
  $('detailTitle').textContent = entry.title;
  const lines = $('detailLines');
  lines.textContent = '';
  lines.append(element('div', 'line muted', `נערכה ${formatTime(entry.localTimestamp)}${entry.summary ? ` · תקציר: ${entry.summary}` : ''}`));
  if (!entry.uploadable) {
    lines.append(element('div', 'line conflict', `התנגשות: ${reasonOf(entry)}`));
  } else if (!entry.allowed) {
    lines.append(element('div', 'line muted', RESTRICTED));
  } else {
    lines.append(element('div', 'line muted', entry.base ? 'ממתינה להעלאה' : 'דף חדש: יעלה רק אם אין באתר דף בשם הזה'));
  }
  if (entry.includesDiscarded) {
    lines.append(element('div', 'line conflict', 'העריכה נעשתה אחרי עריכה שוויתרתם עליה, ולכן כוללת גם את השינויים שלה'));
  }
  if (entry.lastError) {
    lines.append(element('div', 'line error', `הניסיון האחרון נכשל: ${entry.lastError.message}`));
  }
  // The two ways out of a conflict, for now; never an upload over the site
  $('copyBtn').hidden = entry.uploadable;
  $('discardBtn').hidden = entry.uploadable;
  $('discardBtn').disabled = state.uploading;

  const key = `${entry.title}\n${entry.localRev}\n${entry.baseLocalRev}`;
  if (key === shownKey) {
    return;
  }
  shownKey = key;
  $('actionStatus').textContent = '';
  const body = $('detailBody');
  body.textContent = '';
  body.append(element('div', 'placeholder', 'טוען את ההבדלים...'));
  ipcRenderer.invoke('outbox-describe', entry.title).then(shown => {
    if (shownKey !== key) {
      return;
    }
    body.textContent = '';
    if (!shown.success) {
      body.append(element('div', 'line error', shown.error));
    } else if (shown.kind === 'diff') {
      body.append(diffTable(shown.html));
    } else if (shown.kind === 'new') {
      body.append(element('div', 'line muted', 'דף חדש: כל הטקסט נוסף בוויקי המקומי'));
      body.append(element('pre', 'new-page', shown.text));
    } else {
      body.append(element('div', 'line muted', shown.message));
    }
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

selectAll.addEventListener('change', () => {
  const available = entries().filter(choosable);
  if (selectAll.checked) {
    available.forEach(entry => checked.add(entry.title));
  } else {
    checked.clear();
  }
  render();
});

uploadBtn.addEventListener('click', async () => {
  const titles = entries().filter(entry => checked.has(entry.title)).map(entry => entry.title);
  if (titles.length === 0) {
    return;
  }
  const outcome = await ipcRenderer.invoke('outbox-upload', titles);
  if (outcome.success) {
    checked.clear();
    render();
  }
});

$('refreshBtn').addEventListener('click', () => ipcRenderer.invoke('outbox-scan'));
$('closeBtn').addEventListener('click', () => ipcRenderer.invoke('hide-outbox'));
$('loginBtn').addEventListener('click', () => ipcRenderer.invoke('outbox-login'));
$('openSiteBtn').addEventListener('click', () => selected && ipcRenderer.invoke('outbox-open-site', selected));
$('copyBtn').addEventListener('click', async () => {
  if (!selected) {
    return;
  }
  const outcome = await ipcRenderer.invoke('outbox-copy', selected);
  $('actionStatus').textContent = outcome.success ? 'הטקסט המקומי הועתק. אפשר להדביק אותו בעריכה של הדף באתר' : outcome.error;
});
$('discardBtn').addEventListener('click', async () => {
  if (!selected) {
    return;
  }
  const outcome = await ipcRenderer.invoke('outbox-discard', selected);
  if (!outcome.success && !outcome.cancelled) {
    $('actionStatus').textContent = outcome.error;
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    ipcRenderer.invoke('hide-outbox');
  }
});

ipcRenderer.on('outbox-state', (event, next) => {
  state = next;
  render();
});
ipcRenderer.invoke('outbox-state').then(next => {
  state = next;
  render();
  $('outboxScreen').focus();
});
