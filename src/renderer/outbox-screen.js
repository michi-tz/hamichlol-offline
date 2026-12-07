// The screen of the local edits waiting to be uploaded (outbox.html): the
// list, the diff of the edit chosen, and the upload. Everything it shows
// comes from the main process (window.outboxApi, from outbox-preload.js);
// what comes from the wiki is set as text, and the local wiki's diff is
// rebuilt from an allowlist (diff-sanitizer.js).

const api = window.outboxApi;
const { diffTable } = window.OutboxDiff;

// Why an edit cannot be uploaded, in plain Hebrew (outbox.js's reasons). The
// main process gives its own text too; these are what the screen says.
const REASONS = {
  baseUnknown: 'לא ידוע על איזו גרסה של הדף באתר נעשתה העריכה, ולכן אי אפשר לבדוק אם היא דורסת שינוי של מישהו אחר',
  siteRevisionImported: 'אחרי העריכה יובאה מהאתר גרסה אחרת של הדף',
  newerImported: 'אחרי העריכה יובאה מהאתר גרסה חדשה יותר של הדף, והיא מוצגת עכשיו במקום העריכה',
  changedOnSite: 'הדף השתנה באתר מאז הגרסה שעליה נעשתה העריכה, והשינויים שם חופפים לשינויים של העריכה. האתר לא שמר אותה',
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
  changed: 'לא הועלתה',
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
// The edits chosen for upload: title → the local revision shown when chosen
const checked = new Map();
// Why the screen's last upload request was refused before it started
let refusal = null;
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
  return Boolean(state) && !state.blocked && !state.uploading && !state.refreshing && entry.uploadable && entry.allowed;
}

function entries() {
  return state ? state.status.entries : [];
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

function render() {
  if (!state) {
    return;
  }
  const { status, blocked } = state;
  // An edit that is gone, edited again since it was chosen, or no longer
  // uploadable is no longer chosen. While nothing can be uploaded for a while
  // (an upload runs, a login is missing) the choice stays; only the controls
  // are off.
  for (const [title, localRev] of [...checked]) {
    const entry = entries().find(item => item.title === title);
    if (!entry || entry.localRev !== localRev || !entry.uploadable || !entry.allowed) {
      checked.delete(title);
    }
  }
  if (selected && !entries().some(item => item.title === selected)) {
    selected = null;
  }

  $('blockedNotice').hidden = !blocked;
  $('blockedText').textContent = blocked ? blocked.message : '';
  $('loginBtn').hidden = !(blocked && blocked.login);
  const problem = refusal || state.error || status.problem;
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
          checked.set(entry.title, entry.localRev);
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
  if (result.result === 'uploaded' && result.merged) {
    return describeMerged(result);
  }
  const label = RESULTS[result.result] || result.result;
  const reason = result.result === 'conflict' ? (REASONS[result.reason] || result.message) : result.message;
  return reason && result.result !== 'uploaded' && result.result !== 'sending' ? `${label}: ${reason}` : label;
}

// An upload the site merged with a change made there, and the import of its
// page from the site that follows it
function describeMerged(result) {
  if (result.refreshError) {
    return `העריכה עלתה ומוזגה באתר. לא הצלחתי לעדכן את הדף המקומי: ${String(result.refreshError).replace(/[.\s]+$/, '')}. אפשר לייבא אותו מחדש`;
  }
  const label = 'הועלתה ומוזגה באתר עם שינוי שנעשה בו בינתיים';
  if (result.refreshing) {
    return `${label}. מעדכן את הדף המקומי מהאתר...`;
  }
  return result.refreshed ? `${label}. הדף המקומי עודכן לגרסה שבאתר` : label;
}

function renderResults() {
  const results = state.results ? Object.values(state.results) : [];
  $('results').hidden = results.length === 0;
  $('resultsTitle').textContent = state.uploading ? 'מעלה...' : state.refreshing ? 'מייבא מהאתר...' : 'ההעלאה האחרונה';
  const list = $('resultList');
  list.textContent = '';
  for (const result of results) {
    const item = element('li', `result-${result.result}${result.refreshError ? ' refresh-failed' : ''}`);
    item.append(element('strong', null, result.title), document.createTextNode(` – ${describeResult(result)}`));
    if (result.merged && result.refreshError) {
      const retry = element('button', 'refresh-page', 'ייבא מחדש');
      retry.type = 'button';
      retry.disabled = state.uploading || state.refreshing || Boolean(state.blocked);
      retry.addEventListener('click', () => api.refresh(result.title));
      item.append(document.createTextNode(' '), retry);
    }
    list.append(item);
  }
}

function renderSelection() {
  const available = entries().filter(choosable);
  selectAll.disabled = available.length === 0;
  selectAll.checked = available.length > 0 && available.every(entry => checked.has(entry.title));
  selectAll.indeterminate = checked.size > 0 && !selectAll.checked;
  uploadBtn.disabled = checked.size === 0 || !state || Boolean(state.blocked) || state.uploading || state.refreshing;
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
  if (entry.afterMerge) {
    lines.append(element('div', 'line muted', 'העריכה נעשתה אחרי עריכה שכבר עלתה ומוזגה באתר, לפני שהדף עודכן מהאתר. ההבדלים מוצגים מול הגרסה שלפניהן, ולכן כוללים גם את העריכה שכבר עלתה'));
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
  api.describe(entry.title).then(shown => {
    if (shownKey !== key) {
      return;
    }
    body.textContent = '';
    if (!shown.success) {
      body.append(element('div', 'line error', shown.error));
    } else if (shown.kind === 'diff') {
      const { table, rows } = diffTable(shown.html);
      if (rows > 0) {
        body.append(table);
      } else {
        // MediaWiki gives no rows for two revisions of the same text
        body.append(element('div', 'placeholder', shown.html.trim() === ''
          ? 'אין הבדלים בין הגרסאות'
          : 'לא ניתן להציג את ההבדלים בין הגרסאות'));
      }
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
    available.forEach(entry => checked.set(entry.title, entry.localRev));
  } else {
    checked.clear();
  }
  render();
});

// The edits chosen, at the revisions shown when they were chosen. What was
// uploaded leaves the list (and the choice) by itself; what was not stays chosen.
uploadBtn.addEventListener('click', async () => {
  const chosen = entries().filter(entry => checked.has(entry.title)).map(entry => ({ title: entry.title, localRev: checked.get(entry.title) }));
  if (chosen.length === 0) {
    return;
  }
  refusal = null;
  const outcome = await api.upload(chosen);
  refusal = !outcome.success && !outcome.cancelled && !state.error ? outcome.error : null;
  render();
});

$('refreshBtn').addEventListener('click', () => api.scan());
$('closeBtn').addEventListener('click', () => api.close());
$('loginBtn').addEventListener('click', () => api.login());
$('openSiteBtn').addEventListener('click', () => selected && api.openSite(selected));
$('copyBtn').addEventListener('click', async () => {
  if (!selected) {
    return;
  }
  const outcome = await api.copy(selected);
  $('actionStatus').textContent = outcome.success ? 'הטקסט המקומי הועתק. אפשר להדביק אותו בעריכה של הדף באתר' : outcome.error;
});
$('discardBtn').addEventListener('click', async () => {
  if (!selected) {
    return;
  }
  const outcome = await api.discard(selected);
  if (!outcome.success && !outcome.cancelled) {
    $('actionStatus').textContent = outcome.error;
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    api.close();
  }
});

api.onState(next => {
  state = next;
  render();
});
api.state().then(next => {
  state = next;
  render();
  $('outboxScreen').focus();
});
