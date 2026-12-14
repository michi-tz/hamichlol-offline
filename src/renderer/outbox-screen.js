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
  changedOnSite: 'האתר לא שמר את העריכה: בדף שבאתר יש, מאז הגרסה שעליה היא נעשתה, שינויים שחופפים לשינויים שלה',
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
// Every edit that can be uploaded is chosen (the owner's decision, 9 December
// 2026): as the screen opens, and as one comes up while it is open. `offered`
// holds those chosen so (by title), so that one the user left out stays out
// while the screen is open (each opening loads the page afresh: overlay-view.js).
// An edit made again since it was chosen is left out, as before, and not
// chosen again: its new text was not looked at.
// Until the scan that runs as the screen opens ends (state.opening), the list
// may be older than the wiki: then every edit is drawn chosen as the list has
// it, nothing is offered for good, and nothing can be chosen or uploaded.
const offered = new Set();
// Why the screen's last upload request was refused before it started
let refusal = null;
// The diff shown: { key, shown } (key: title and local revision)
let shownKey = null;
// The merged upload whose site text is shown, instead of an edit
let shownRefresh = null;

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
  return Boolean(state) && !state.opening && !state.blocked && !state.uploading && !state.refreshing && entry.uploadable && entry.allowed;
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
  const offerable = entries().filter(entry => entry.uploadable && entry.allowed);
  if (state.opening) {
    // Drawn chosen as the list has them now; offered once the scan ends
    checked.clear();
    offerable.forEach(entry => checked.set(entry.title, entry.localRev));
  } else {
    // Gone from the list, or no longer one to upload: chosen again when it
    // comes back
    for (const title of [...offered]) {
      if (!offerable.some(entry => entry.title === title)) {
        offered.delete(title);
      }
    }
    for (const entry of offerable) {
      if (!offered.has(entry.title)) {
        offered.add(entry.title);
        checked.set(entry.title, entry.localRev);
      }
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
  renderMerged();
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

// An upload whose text on the site is not the one sent (a merge), and the
// import of its page from the site that follows it
function describeMerged(result) {
  const label = result.otherChange ? 'הועלתה ומוזגה באתר עם שינוי שנעשה בו בינתיים' : 'הועלתה. הטקסט שנשמר באתר שונה מהטקסט ששלחת';
  const warning = result.warning ? `. ${result.warning}` : '';
  if (result.refreshing) {
    return `${label}${warning}. מעדכן את הדף המקומי מהאתר...${result.refreshNote ? ` (${result.refreshNote})` : ''}`;
  }
  if (result.refreshed) {
    return `${label}${warning}. הדף המקומי עודכן לגרסה שבאתר`;
  }
  if (result.refreshStatus === 'deleted' || result.refreshStatus === 'underLocal') {
    return `${label}${warning}. ${result.refreshError}`;
  }
  if (result.refreshError) {
    const done = result.otherChange ? 'העריכה עלתה ומוזגה באתר' : 'העריכה עלתה לאתר, והטקסט שם שונה מהטקסט ששלחת';
    return `${done}${warning}. לא הצלחתי לעדכן את הדף המקומי: ${String(result.refreshError).replace(/[.\s]+$/, '')}. אפשר לייבא אותו מחדש (ברשימה למעלה)`;
  }
  return `${label}${warning}`;
}

// The merged uploads (status.refreshes): their pages' import from the site
const REFRESH_TEXT = {
  pending: 'עדיין לא יובא מהאתר',
  done: 'הדף המקומי עודכן לגרסה שבאתר',
  underLocal: 'הגרסה מהאתר יובאה, אבל העריכה המקומית מאוחרת ממנה לפי השעון, והיא שמוצגת בוויקי המקומי',
  deleted: 'הדף נמחק מהאתר'
};

function renderMerged() {
  const records = state.status.refreshes || [];
  $('mergedBox').hidden = records.length === 0;
  const list = $('mergedList');
  list.textContent = '';
  const busy = state.uploading || state.refreshing || Boolean(state.blocked);
  for (const record of records) {
    const item = element('li', `refresh-${record.status}`);
    item.dataset.title = record.title;
    item.append(element('strong', null, record.title));
    let text = REFRESH_TEXT[record.status] || record.status;
    if (record.status === 'pending' && record.error) {
      text += `: ${String(record.error).replace(/[.\s]+$/, '')}`;
    }
    if (state.refreshing && record.status === 'pending') {
      text = `מייבא מהאתר...${state.status.refreshNote ? ` (${state.status.refreshNote})` : ''}`;
    }
    item.append(document.createTextNode(` – ${text}${record.warning ? `. ${record.warning}` : ''}`));
    const button = (className, label, action, disabled = false) => {
      const node = element('button', className, label);
      node.type = 'button';
      node.disabled = disabled;
      node.addEventListener('click', action);
      item.append(node);
    };
    if (record.status === 'pending') {
      button('refresh-page', 'ייבא מחדש', () => api.refresh(record.title), busy);
    }
    if (record.status === 'done') {
      button('refresh-diff', 'מה נשמר באתר', () => showRefresh(record.title));
    }
    if (record.status !== 'pending') {
      button('refresh-dismiss', 'הסר מהרשימה', () => api.refreshDismiss(record.title), state.refreshing);
    }
    list.append(item);
  }
}

function showRefresh(title) {
  shownRefresh = title;
  selected = null;
  shownKey = `refresh\n${title}`;
  render();
  const body = $('detailBody');
  body.textContent = '';
  body.append(element('div', 'placeholder', 'טוען את ההבדלים...'));
  api.refreshDiff(title).then(shown => {
    if (shownRefresh !== title) {
      return;
    }
    body.textContent = '';
    if (!shown.success) {
      body.append(element('div', 'line error', shown.error));
      return;
    }
    const { table, rows } = diffTable(shown.html, ['מה ששלחת', 'מה שנשמר באתר']);
    if (rows > 0) {
      body.append(element('div', 'line muted', 'כך נראה הדף באתר לעומת מה ששלחת'));
      body.append(table);
    } else {
      body.append(element('div', 'placeholder', shown.html.trim() === '' ? 'הטקסט שנשמר באתר זהה לטקסט ששלחת' : 'לא ניתן להציג את ההבדלים'));
    }
  });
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
    list.append(item);
  }
}

function renderSelection() {
  // Against every edit that can be uploaded, also while the controls are off
  // (no login, say): they are chosen all the same
  const offerable = entries().filter(entry => entry.uploadable && entry.allowed);
  selectAll.disabled = !entries().some(choosable);
  selectAll.checked = offerable.length > 0 && offerable.every(entry => checked.has(entry.title));
  selectAll.indeterminate = checked.size > 0 && !selectAll.checked;
  uploadBtn.disabled = checked.size === 0 || !state || state.opening || Boolean(state.blocked) || state.uploading || state.refreshing;
  $('selectionCount').textContent = checked.size ? `נבחרו ${checked.size}` : '';
}

function choose(title) {
  selected = title;
  shownRefresh = null;
  render();
}

// Why a conflict has no "resolve" button (see RESOLVABLE in outbox.js)
const UNRESOLVABLE = {
  deletedOnSite: 'אין כאן כפתור פתרון: הדף נמחק מהאתר, ולכן אין גרסה למזג איתה. אפשר להעתיק את הטקסט או לוותר על העריכה',
  existsOnSite: 'אין כאן כפתור פתרון: באתר יש דף אחר בשם הזה, ולא גרסה של הדף שנוצר כאן. אפשר לפתוח אותו באתר, להעתיק את הטקסט או לוותר על העריכה',
  pageGone: 'אין כאן כפתור פתרון: הדף נמחק או הועבר בוויקי המקומי. כשהוא יחזור לשם הזה אפשר יהיה לפתור',
  pageReplaced: 'אין כאן כפתור פתרון: בשם הזה יש עכשיו דף אחר בוויקי המקומי. כשהדף של העריכה יחזור לשם הזה אפשר יהיה לפתור',
  mergedOnSite: 'אין כאן כפתור פתרון: העריכה כבר עלתה ומוזגה באתר. אחרי שהדף ייובא מחדש מהאתר אפשר לוותר עליה'
};
const reasonKey = entry => entry.pageState || entry.conflict;

function renderDetail() {
  if (shownRefresh) {
    const record = (state.status.refreshes || []).find(item => item.title === shownRefresh);
    if (record) {
      $('detailHead').hidden = false;
      $('detailTitle').textContent = record.title;
      const lines = $('detailLines');
      lines.textContent = '';
      lines.append(element('div', 'line muted', record.otherChange
        ? 'העריכה מוזגה באתר עם שינוי שנעשה בו בינתיים'
        : 'הטקסט שנשמר באתר שונה מהטקסט ששלחת, או שהיה צריך לבדוק אותו'));
      $('copyBtn').hidden = true;
      $('discardBtn').hidden = true;
      $('resolveBtn').hidden = true;
      return;
    }
    shownRefresh = null;
  }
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
    lines.append(element('div', 'line conflict', 'העריכה נעשתה אחרי עריכה שכבר עלתה לאתר, לפני שהדף עודכן מהאתר. ההבדלים מוצגים מול הגרסה שלפני שתיהן, ולכן כוללים גם את מה שכבר עלה. מחיקה של טקסט שכבר עלה עלולה לא לעבור לאתר'));
  }
  if (entry.sentUnconfirmed) {
    lines.append(element('div', 'line conflict', 'גרסה קודמת של העריכה נשלחה, והתשובה של האתר לא הגיעה, ולכן ייתכן שהיא כבר שמורה שם. מחיקה של טקסט מהגרסה ההיא עלולה לא לעבור לאתר'));
  }
  if (entry.includesDiscarded) {
    lines.append(element('div', 'line conflict', 'העריכה נעשתה אחרי עריכה שוויתרתם עליה, ולכן כוללת גם את השינויים שלה'));
  }
  if (entry.lastError) {
    lines.append(element('div', 'line error', `הניסיון האחרון נכשל: ${entry.lastError.message}`));
  }
  // The site's text was put on top for a resolution not saved yet: as the
  // bar says it while the form is open (RESOLVE_NOTICE_SITE_COPY in main.js)
  if (entry.showsSiteCopy) {
    lines.append(element('div', 'line conflict', 'הדף מציג כרגע את הגרסה שבאתר; העריכה שלך שמורה'));
  }
  // The ways out of a conflict; never an upload over the site
  $('copyBtn').hidden = entry.uploadable;
  $('discardBtn').hidden = entry.uploadable;
  $('discardBtn').disabled = state.uploading;
  $('resolveBtn').hidden = !entry.resolvable;
  $('resolveBtn').disabled = Boolean(state.uploading || state.refreshing || state.resolving || state.blocked);
  if (state.resolving === entry.title) {
    lines.append(element('div', 'line muted', 'מביא את הגרסה הנוכחית של הדף מהאתר...'));
  } else if (entry.resolvable) {
    lines.append(element('div', 'line muted', 'פתרון: הגרסה הנוכחית של הדף מיובאת מהאתר, וטופס העריכה של הוויקי המקומי נפתח עם הטקסט שלכם. בשמירה מדיה־ויקי ממזגת את השינויים, או מציגה את שתי הגרסאות כדי שתמזגו אותן בעצמכם'));
  } else if (!entry.uploadable && UNRESOLVABLE[reasonKey(entry)]) {
    lines.append(element('div', 'line muted', UNRESOLVABLE[reasonKey(entry)]));
  }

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
$('resolveBtn').addEventListener('click', async () => {
  if (!selected) {
    return;
  }
  $('actionStatus').textContent = '';
  const outcome = await api.resolve(selected);
  if (!outcome.success) {
    $('actionStatus').textContent = outcome.error;
  } else if (outcome.message) {
    // Settled with no form
    $('actionStatus').textContent = outcome.message;
  }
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
