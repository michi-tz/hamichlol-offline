// Reads what synchronisation needs from a MediaWiki XML export (the format of
// Special:Export and dumpBackup.php), without holding the file in memory: the
// site it came from and, for every page, its title and the latest revision in
// the file. Page texts are skipped, so files of several gigabytes are read in
// a single pass with little memory.
//
// A file compressed with gzip (.xml.gz) is read as well; importDump.php reads
// it too.

const fs = require('fs');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

// Elements whose text is kept, by their path from the root element
const SITEINFO_FIELDS = new Set(['sitename', 'dbname', 'base', 'generator']);
const PAGE_FIELDS = new Set(['title', 'ns', 'id']);
const REVISION_FIELDS = new Set(['id', 'timestamp', 'sha1']);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : whole;
  });
}

class ExportFormatError extends Error {}

// A parser fed with pieces of the document (write) and told when it ends
// (end). Returns { siteinfo, pages } from end().
class ExportParser {
  constructor() {
    this.rest = '';
    this.stack = [];
    this.text = null; // text of the element being kept, else null
    this.siteinfo = {};
    this.pages = [];
    this.page = null;
    this.revision = null;
    this.sawRoot = false;
  }

  write(chunk) {
    let data = this.rest + chunk;
    let pos = 0;
    for (;;) {
      const open = data.indexOf('<', pos);
      if (open === -1) {
        this.addText(data.slice(pos));
        pos = data.length;
        break;
      }
      this.addText(data.slice(pos, open));
      let close;
      let kind = 'tag';
      if (data.startsWith('<!--', open)) {
        close = data.indexOf('-->', open + 4);
        kind = 'comment';
      } else if (data.startsWith('<![CDATA[', open)) {
        close = data.indexOf(']]>', open + 9);
        kind = 'cdata';
      } else {
        close = data.indexOf('>', open + 1);
      }
      if (close === -1) {
        // The rest of this markup comes with the next piece
        pos = open;
        break;
      }
      if (kind === 'cdata') {
        if (this.text !== null) {
          this.text += data.slice(open + 9, close);
        }
        pos = close + 3;
      } else if (kind === 'comment') {
        pos = close + 3;
      } else {
        this.tag(data.slice(open + 1, close));
        pos = close + 1;
      }
    }
    // Only markup cut in two is carried over: text was already taken
    this.rest = data.slice(pos);
  }

  addText(text) {
    if (this.text !== null && text) {
      this.text += text;
    }
  }

  tag(content) {
    if (content[0] === '?' || content[0] === '!') {
      return; // XML declaration, doctype
    }
    if (content[0] === '/') {
      this.closeElement(content.slice(1).trim());
      return;
    }
    const selfClosing = content.endsWith('/');
    const name = (selfClosing ? content.slice(0, -1) : content).trim().split(/\s+/)[0];
    this.openElement(name);
    if (selfClosing) {
      this.closeElement(name);
    }
  }

  path() {
    return this.stack.join('/');
  }

  openElement(name) {
    if (this.stack.length === 0) {
      if (name !== 'mediawiki') {
        throw new ExportFormatError('הקובץ אינו ייצוא XML של מדיה־ויקי');
      }
      this.sawRoot = true;
    }
    this.stack.push(name);
    const where = this.path();
    if (where === 'mediawiki/page') {
      this.page = { title: null, ns: null, id: null, revision: null };
    } else if (where === 'mediawiki/page/revision') {
      this.revision = { id: null, timestamp: null, sha1: null };
    } else if (this.keeps(where)) {
      this.text = '';
    }
  }

  keeps(where) {
    const parts = where.split('/');
    const field = parts[parts.length - 1];
    const parent = parts.slice(0, -1).join('/');
    return (parent === 'mediawiki/siteinfo' && SITEINFO_FIELDS.has(field)) ||
      (parent === 'mediawiki/page' && PAGE_FIELDS.has(field)) ||
      (parent === 'mediawiki/page/revision' && REVISION_FIELDS.has(field));
  }

  closeElement(name) {
    const where = this.path();
    if (this.stack[this.stack.length - 1] !== name) {
      throw new ExportFormatError(`מבנה ה-XML שבור: </${name}> במקום </${this.stack[this.stack.length - 1] || ''}>`);
    }
    if (this.text !== null) {
      const value = decodeEntities(this.text).trim();
      const field = name;
      if (where.startsWith('mediawiki/siteinfo/')) {
        this.siteinfo[field] = value;
      } else if (where.startsWith('mediawiki/page/revision/')) {
        this.revision[field] = value;
      } else if (where.startsWith('mediawiki/page/')) {
        this.page[field] = value;
      }
      this.text = null;
    } else if (where === 'mediawiki/page/revision') {
      const latest = this.page.revision;
      // The latest revision of the page in the file; the file can hold more
      // (when exported with the history), in any order
      if (!latest || (this.revision.timestamp || '') > (latest.timestamp || '') ||
          ((this.revision.timestamp || '') === (latest.timestamp || '') && Number(this.revision.id) > Number(latest.id))) {
        this.page.revision = this.revision;
      }
      this.revision = null;
    } else if (where === 'mediawiki/page') {
      const { title, ns, id, revision } = this.page;
      if (title && revision && revision.id) {
        this.pages.push({
          title,
          ns: Number(ns),
          pageId: Number(id),
          revId: Number(revision.id),
          timestamp: revision.timestamp,
          sha1: revision.sha1 || null
        });
      }
      this.page = null;
    }
    this.stack.pop();
  }

  end() {
    if (!this.sawRoot) {
      throw new ExportFormatError('הקובץ אינו ייצוא XML של מדיה־ויקי');
    }
    if (this.stack.length > 0) {
      throw new ExportFormatError('הקובץ נקטע לפני סופו');
    }
    return { siteinfo: this.siteinfo, pages: this.pages };
  }
}

// How the file is compressed, from its first bytes: 'gzip', 'bzip2', '7z' or null
function compressionOf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(6);
    const read = fs.readSync(fd, head, 0, 6, 0);
    if (read >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
      return 'gzip';
    }
    if (read >= 3 && head.toString('latin1', 0, 3) === 'BZh') {
      return 'bzip2';
    }
    if (read >= 6 && head.equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))) {
      return '7z';
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// Read the export in `file`: { siteinfo: { sitename, dbname, base, generator },
// pages: [{ title, ns, pageId, revId, timestamp, sha1 }] }, the page id and
// revision of the site the file came from. Rejects with a message in Hebrew
// for a file that is not an export.
function readExport(file) {
  return new Promise((resolve, reject) => {
    let compression;
    try {
      compression = compressionOf(file);
    } catch (error) {
      reject(new Error(`לא ניתן לקרוא את הקובץ: ${error.message}`));
      return;
    }
    if (compression === 'bzip2' || compression === '7z') {
      reject(new Error('קובץ דחוס ב-bzip2 או ב-7z אינו נתמך. אפשר לפרוס אותו, או לדחוס אותו ב-gzip'));
      return;
    }
    const parser = new ExportParser();
    const decoder = new StringDecoder('utf8');
    const source = fs.createReadStream(file);
    const stream = compression === 'gzip' ? source.pipe(zlib.createGunzip()) : source;
    let failed = false;
    const fail = error => {
      if (failed) {
        return;
      }
      failed = true;
      source.destroy();
      if (stream !== source) {
        stream.destroy();
      }
      reject(error instanceof ExportFormatError ? new Error(error.message) : new Error(`לא ניתן לקרוא את הקובץ: ${error.message}`));
    };
    source.on('error', fail);
    stream.on('error', fail);
    stream.on('data', chunk => {
      try {
        parser.write(decoder.write(chunk));
      } catch (error) {
        fail(error);
      }
    });
    stream.on('end', () => {
      if (failed) {
        return;
      }
      try {
        parser.write(decoder.end());
        resolve(parser.end());
      } catch (error) {
        fail(error);
      }
    });
  });
}

module.exports = { readExport, ExportParser, decodeEntities };
