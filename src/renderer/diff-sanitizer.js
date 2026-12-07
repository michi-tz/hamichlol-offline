// The local wiki's diff (the rows of MediaWiki's TableDiffFormatter), rebuilt
// for the screen of the local edits from an allowlist: only the elements and
// attributes below, never a link, a script, a style, an image or a form.
// Whatever else the rows hold is kept as its text. Also run by the window's
// tests on hostile input (window.OutboxDiff).

(function() {
  // Element → the attributes it keeps
  const ALLOWED = { TR: [], TD: ['colspan', 'class', 'data-marker'], TH: ['colspan', 'class'], DIV: ['class'], SPAN: ['class'], DEL: ['class'], INS: ['class'], BR: [] };
  // Dropped with all they hold: their text is not text the user wrote
  const DROPPED = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'IMG', 'SVG', 'MATH', 'LINK', 'META', 'NOSCRIPT', 'TITLE',
    'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'VIDEO', 'AUDIO', 'CANVAS', 'FRAME', 'FRAMESET', 'PORTAL', 'BASE']);
  const CLASS = /^(diff|diffchange)[a-z-]*$/;

  function copyAllowed(source, target) {
    for (const node of source.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        target.append(document.createTextNode(node.textContent));
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }
      const tag = node.tagName.toUpperCase();
      // Not in the HTML namespace (SVG, MathML): dropped, whatever it is called
      if (DROPPED.has(tag) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(ALLOWED, tag)) {
        // Its text only (a link to a moved paragraph, say)
        copyAllowed(node, target);
        continue;
      }
      const copy = document.createElement(tag.toLowerCase());
      let marker = null;
      for (const name of ALLOWED[tag]) {
        const value = node.getAttribute(name);
        if (value === null) {
          continue;
        }
        if (name === 'class') {
          const classes = value.split(/\s+/).filter(item => CLASS.test(item));
          if (classes.length) {
            copy.className = classes.join(' ');
          }
        } else if (name === 'colspan') {
          if (/^[1-4]$/.test(value)) {
            copy.setAttribute('colspan', value);
          }
        } else if (name === 'data-marker' && value.length <= 2) {
          // Shown as the cell's text (never as markup)
          marker = value;
        }
      }
      if (marker !== null) {
        copy.append(document.createTextNode(marker));
      }
      copyAllowed(node, copy);
      target.append(copy);
    }
  }

  // The rows `html` as a table of the screen: { table, rows } (rows: how many
  // rows with cells came through). `labels`: the headings of the two sides
  function diffTable(html, labels = ['הגרסה שעליה נעשתה העריכה', 'הגרסה המקומית']) {
    // An inert document: nothing in it runs or loads
    const parsed = new DOMParser().parseFromString(`<table><tbody>${String(html)}</tbody></table>`, 'text/html');
    const table = document.createElement('table');
    table.className = 'diff';
    const columns = document.createElement('colgroup');
    for (const name of ['diff-marker', 'diff-content', 'diff-marker', 'diff-content']) {
      const column = document.createElement('col');
      column.className = name;
      columns.append(column);
    }
    table.append(columns);
    const head = document.createElement('thead');
    const row = document.createElement('tr');
    for (const label of labels) {
      const cell = document.createElement('th');
      cell.colSpan = 2;
      cell.textContent = label;
      row.append(cell);
    }
    head.append(row);
    const body = document.createElement('tbody');
    const source = parsed.querySelector('tbody');
    if (source) {
      copyAllowed(source, body);
    }
    table.append(head, body);
    const rows = [...body.children].filter(child => child.tagName === 'TR' && child.querySelector('td')).length;
    return { table, rows };
  }

  window.OutboxDiff = { diffTable, ALLOWED, CLASS };
}());
