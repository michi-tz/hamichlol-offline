// A stand-in for the Hamichlol site, for the sync tests: the OAuth 2.0
// endpoints of the OAuth extension (rest.php) and the action API (api.php),
// on 127.0.0.1, in the test's own process.
//
//   GET  /w/rest.php/oauth2/authorize    what the browser opens: answers, as an
//        approving user would, with a redirect to redirect_uri with a code
//        (or with error=access_denied while `deny` is set)
//   POST /w/rest.php/oauth2/access_token  authorization_code (checks the PKCE
//        verifier, the client and the redirect_uri) and refresh_token grants.
//        Every refresh revokes the refresh token used, as the site does.
//   GET  /w/rest.php/oauth2/resource/profile  { username }
//   GET  /w/api.php                      meta=notifications (the list in
//        `notifications`, each with its `section`: 'alert' (the default) or
//        'message'; grouped by section with notgroupbysection); meta=tokens
//        (type=csrf); prop=revisions with titles (the pages in `pages`; with
//        rvprop sha1, the SHA-1 of the text); export with titles (the XML of
//        Special:Export of their current revisions, as the site's action API
//        gives it in query.export); anything else answers an error
//   POST /w/api.php                      action=edit, as the site checks it:
//        the edit token, nocreate (missingtitle), createonly
//        (articleexists), invalid titles (invalidtitle), protected pages and
//        change tags; and baserevid against the page's current revision, as
//        MediaWiki's EditPage: the edit is merged into the page (merge3) when
//        the changes neither overlap nor touch, else editconflict. The fake's
//        merge3 follows GNU diff3's (see merge3 below), and gives the current
//        text when it is the edit's (no change: a null edit, answered nochange
//        and not listed in `edits`).
//        A saved edit becomes the page's current revision, and is listed in
//        `edits`.
//
// Switches (properties of the returned object):
//   blocked    every answer is Cloudflare's HTML challenge (403)
//   revoked    the tokens are refused (as after the user revoked the access)
//   deny       the user does not approve the access
//   expiresIn  the lifetime of access tokens, in seconds
//   apiRefuses the action API refuses every token (as for a blocked user),
//              while the token endpoint still renews them
//   noRefreshToken  tokens are issued without a refresh token
//   delayMs    every answer of the token endpoint and the API waits this long
//   tokenEndpointStatus  the token endpoint answers this HTTP status with a
//              JSON error that is not an OAuth refusal (e.g. 404, 500)
//   pages      the site's pages: { "<title>": { revid, timestamp, text, user } }
//   protected  titles only administrators may edit (protectedpage)
//   definedTags  the change tags edits may carry
//   badTokenOnce  the next edit is refused with badtoken (as after the
//              session behind the token ended), and a new token is issued
//   badTokenTimes  as badTokenOnce, for this many edits
//   unreachableOnEdit  the next edits are cut off (no answer at all) before
//              they are saved
//   cutAfterSave  the next edit is saved, and then cut off (no answer)
//   history    the texts of earlier revisions of the site, by revid (the
//              base of a merge); saved and replaced revisions are added
//   changeBeforeEdit  a title someone else edits on the site just before the
//              app's edit (" (someone else)" added to its last line); or
//              { title, self: true }: this account edits it (as from another
//              device)
//   editAnswer  the next edit is saved, and answered with this `edit` object
//   editError  the next edit (every edit, with editErrorStays) is refused with
//              this { code, text, status (HTTP, default 200) }
//   onEdit     a function each edit request calls first, with its parameters
//   changeDuringEdit  { title, text }: someone else saves `text` on the page
//              after the site loaded it for the edit, and before the save
//              (which reloads it): the answer's oldrevid is still the
//              revision loaded first, as ApiEditPage's (getRevIdFetched)
//   deleteDuringEdit  a title deleted after the edit's nocreate check, and
//              made again by the save (new: true), as when
//              AccidentalRecreationConstraint misses the deletion
//   exportOmit, exportStale  titles the export leaves out, or gives at the
//              revision before the current one (a lagging replica)
//   exportBase  the <base> of exports (another site's)
//   generator  the <generator> of exports
//   exportFails  the next this many exports answer a database error
// Titles holding [ ] { } | # < > are invalid. Edits with basetimestamp are
// checked as MediaWiki does: a change since by this account is no conflict.
// `requests` lists what was asked: { method, path, params, auth }; `edits`,
// the edits saved: the parameters they were sent with.

const crypto = require('crypto');
const http = require('http');

const base64url = buffer => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function startFakeSite({ clientId = 'test-client', username = 'מוטי בוט' } = {}) {
  const site = {
    clientId,
    username,
    blocked: false,
    revoked: false,
    deny: false,
    expiresIn: 3600,
    tokenEndpointStatus: null,
    delayMs: 0,
    apiRefuses: false,
    noRefreshToken: false,
    requests: [],
    notifications: [],
    pages: {},
    protected: [],
    definedTags: [],
    badTokenOnce: false,
    badTokenTimes: 0,
    history: {},
    historyInfo: {},
    changeDuringEdit: null,
    deleteDuringEdit: null,
    exportOmit: [],
    exportStale: [],
    exportBase: null,
    generator: 'MediaWiki 1.46.0',
    exportFails: 0,
    cutAfterSave: false,
    editAnswer: null,
    editError: null,
    editErrorStays: false,
    onEdit: null,
    unreachableOnEdit: false,
    changeBeforeEdit: null,
    edits: [],
    nextRevId: 1000,
    csrfToken: 'csrf-token-1+\\',
    codes: new Map(),
    accessTokens: new Set(),
    refreshTokens: new Set(),
    refreshCount: 0
  };

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  const issueTokens = () => {
    const accessToken = base64url(crypto.randomBytes(16));
    const refreshToken = base64url(crypto.randomBytes(16));
    site.accessTokens.add(accessToken);
    if (site.noRefreshToken) {
      return { token_type: 'Bearer', expires_in: site.expiresIn, access_token: accessToken };
    }
    site.refreshTokens.add(refreshToken);
    return { token_type: 'Bearer', expires_in: site.expiresIn, access_token: accessToken, refresh_token: refreshToken };
  };

  const bearer = req => (/^Bearer (.+)$/.exec(req.headers.authorization || '') || [])[1] || null;
  const tokenOk = req => !site.revoked && site.accessTokens.has(bearer(req));

  const fail = (res, code, text) => json(res, 200, { errors: [{ code, text, module: 'edit' }], docref: 'See the API help' });

  // The text of the site's revision `revid`, if it is known
  const textOf = revid => {
    if (Object.prototype.hasOwnProperty.call(site.history, revid)) {
      return site.history[revid];
    }
    const page = Object.values(site.pages).find(candidate => candidate.revid === revid);
    return page ? page.text : null;
  };
  // Replace the page `title` with `page` (made on the one it replaces, unless
  // it says parentid), keeping the one it replaces
  const replace = (title, page) => {
    const before = site.pages[title];
    if (before) {
      site.history[before.revid] = before.text;
      site.historyInfo[before.revid] = { revid: before.revid, parentid: before.parentid || 0, timestamp: before.timestamp, title, text: before.text };
    }
    site.pages[title] = { parentid: before ? before.revid : 0, ...page };
  };
  // The site's revision `revid`: { revid, parentid, timestamp, title, text }
  const revisionOf = revid => {
    const title = Object.keys(site.pages).find(candidate => site.pages[candidate].revid === revid);
    if (title) {
      const page = site.pages[title];
      return { revid, parentid: page.parentid || 0, timestamp: page.timestamp, title, text: page.text };
    }
    return site.historyInfo[revid] || null;
  };
  // merge3 of `mine` and `yours`, both made on `base`, as MediaWiki's
  // TextContentHandler::merge3 and wfMerge (GNU diff3 --overlap-only, then
  // --merge): null when they conflict. The changes of each side are the hunks
  // of a line diff from the base (longest common subsequence); hunks of the
  // two sides that overlap or touch in the base (adjacent lines, or an
  // insertion at the edge of a change) are one block, which conflicts unless
  // both sides made it the same. Compared with diff3 itself on 3000 random
  // texts (no difference); the alignment of a diff with several equally
  // short answers may still differ from GNU diff's.
  function lineHunks(a, b) {
    const n = a.length;
    const m = b.length;
    const common = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
      }
    }
    const hunks = [];
    let current = null;
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        if (current) {
          hunks.push(current);
          current = null;
        }
        i++;
        j++;
        continue;
      }
      if (!current) {
        current = { start: i, end: i, lines: [] };
      }
      if (j < m && (i >= n || common[i][j + 1] >= common[i + 1][j])) {
        current.lines.push(b[j]);
        j++;
      } else {
        i++;
        current.end = i;
      }
    }
    if (current) {
      hunks.push(current);
    }
    return hunks;
  }
  function merge3(base, mine, yours) {
    if (mine === yours) {
      return yours;
    }
    if (base === yours) {
      return mine;
    }
    if (base === null) {
      return null;
    }
    // wfMerge writes each text trimmed at its end
    const [o, m, y] = [base, mine, yours].map(text => text.replace(/\s+$/, '').split('\n'));
    const all = [...lineHunks(o, m).map(hunk => ({ ...hunk, side: 'mine' })), ...lineHunks(o, y).map(hunk => ({ ...hunk, side: 'yours' }))]
      .sort((p, q) => p.start - q.start || p.end - q.end);
    const blocks = [];
    for (const hunk of all) {
      const last = blocks[blocks.length - 1];
      if (last && hunk.start <= last.end) {
        last.end = Math.max(last.end, hunk.end);
        last.hunks.push(hunk);
        last.sides.add(hunk.side);
      } else {
        blocks.push({ start: hunk.start, end: hunk.end, hunks: [hunk], sides: new Set([hunk.side]) });
      }
    }
    const version = (block, side) => {
      const lines = [];
      let at = block.start;
      for (const hunk of block.hunks.filter(candidate => candidate.side === side)) {
        lines.push(...o.slice(at, hunk.start), ...hunk.lines);
        at = hunk.end;
      }
      lines.push(...o.slice(at, block.end));
      return lines;
    };
    const merged = [];
    let at = 0;
    for (const block of blocks) {
      merged.push(...o.slice(at, block.start));
      if (block.sides.size === 1) {
        merged.push(...version(block, [...block.sides][0]));
      } else {
        const ofMine = version(block, 'mine');
        if (ofMine.join('\n') !== version(block, 'yours').join('\n')) {
          return null;
        }
        merged.push(...ofMine);
      }
      at = block.end;
    }
    merged.push(...o.slice(at));
    return merged.join('\n');
  }
  const sha1 = text => crypto.createHash('sha1').update(text, 'utf8').digest('hex');
  // As exports write it: base 36, 31 characters
  const sha1Base36 = text => BigInt(`0x${sha1(text)}`).toString(36).padStart(31, '0');
  const escapeXml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const NAMESPACES = { 'משתמש': 2, 'תבנית': 10, 'יחידה': 828, 'קטגוריה': 14, 'המכלול': 4 };
  function exportXml(titles) {
    const pages = titles.filter(title => site.pages[title] && !site.exportOmit.includes(title)).map(title => {
      const current = site.pages[title];
      const page = site.exportStale.includes(title) && revisionOf(current.parentid) ? revisionOf(current.parentid) : current;
      const prefix = title.includes(':') ? title.slice(0, title.indexOf(':')) : '';
      return `  <page>
    <title>${escapeXml(title)}</title>
    <ns>${NAMESPACES[prefix] || 0}</ns>
    <id>1</id>
    <revision>
      <id>${page.revid}</id>
      <timestamp>${page.timestamp}</timestamp>
      <contributor><username>${escapeXml(page.user || 'someone')}</username><id>5</id></contributor>
      <model>wikitext</model>
      <format>text/x-wiki</format>
      <text bytes="${Buffer.byteLength(page.text)}" xml:space="preserve">${escapeXml(page.text)}</text>
      <sha1>${sha1Base36(page.text)}</sha1>
    </revision>
  </page>
`;
    });
    return `<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.11/" version="0.11" xml:lang="he">
  <siteinfo>
    <sitename>המכלול</sitename>
    <base>${site.exportBase || 'https://www.hamichlol.org.il/%D7%A2%D7%9E%D7%95%D7%93_%D7%A8%D7%90%D7%A9%D7%99'}</base>
    <generator>${site.generator}</generator>
  </siteinfo>
${pages.join('')}</mediawiki>
`;
  }

  // action=edit, as MediaWiki's ApiEditPage and EditPage answer it
  function edit(req, res, params) {
    if (site.unreachableOnEdit) {
      // Cut off without an answer
      req.socket.destroy();
      return;
    }
    if (!bearer(req)) {
      fail(res, 'permissiondenied', 'You do not have permission to edit this page.');
      return;
    }
    if (site.onEdit) {
      site.onEdit(params);
    }
    if (site.badTokenOnce) {
      site.badTokenOnce = false;
      site.badTokenTimes = Math.max(site.badTokenTimes, 1);
    }
    if (site.badTokenTimes > 0) {
      site.badTokenTimes -= 1;
      site.csrfToken = `csrf-token-${site.requests.length}+\\`;
      fail(res, 'badtoken', 'Invalid CSRF token.');
      return;
    }
    if (params.token !== site.csrfToken) {
      fail(res, 'badtoken', 'Invalid CSRF token.');
      return;
    }
    if (site.editError) {
      const { code, text, status = 200 } = site.editError;
      site.editError = site.editErrorStays ? site.editError : null;
      json(res, status, { errors: [{ code, text, module: 'edit' }], docref: 'See the API help' });
      return;
    }
    for (const tag of (params.tags || '').split('|').filter(Boolean)) {
      if (!site.definedTags.includes(tag)) {
        fail(res, 'tags-apply-not-allowed-one', `The tag "${tag}" is not allowed to be manually applied.`);
        return;
      }
    }
    const change = site.changeBeforeEdit && (site.changeBeforeEdit.title || site.changeBeforeEdit);
    if (change === params.title && site.pages[params.title]) {
      // Someone (or this account, with `self`) edits the page meanwhile
      const self = Boolean(site.changeBeforeEdit.self);
      site.changeBeforeEdit = null;
      const page = site.pages[params.title];
      replace(params.title, { revid: site.nextRevId++, timestamp: '2026-12-07T09:00:00Z', text: `${page.text} (someone else)`, user: self ? site.username : 'someone' });
    }
    if (/[[\]{}|#<>]/.test(params.title)) {
      fail(res, 'invalidtitle', `Bad title "${params.title}".`);
      return;
    }
    const page = site.pages[params.title];
    if (params.createonly && page) {
      fail(res, 'articleexists', 'The article you tried to create has been created already.');
      return;
    }
    if (params.nocreate && !page) {
      fail(res, 'missingtitle', "The page you specified doesn't exist.");
      return;
    }
    if (site.protected.includes(params.title)) {
      fail(res, 'protectedpage', 'This page has been protected to prevent editing or other actions.');
      return;
    }
    // What ApiEditPage loaded before the save: its oldrevid
    const fetched = page ? page.revid : 0;
    if (site.changeDuringEdit && site.changeDuringEdit.title === params.title && page) {
      const { text: changed } = site.changeDuringEdit;
      site.changeDuringEdit = null;
      replace(params.title, { revid: site.nextRevId++, timestamp: '2026-12-07T09:30:00Z', text: changed, user: 'someone' });
    }
    if (site.deleteDuringEdit === params.title && page) {
      site.deleteDuringEdit = null;
      site.history[page.revid] = page.text;
      site.historyInfo[page.revid] = { revid: page.revid, parentid: page.parentid || 0, timestamp: page.timestamp, title: params.title, text: page.text };
      delete site.pages[params.title];
    }
    return save(req, res, params, fetched);
  }

  // The save of an edit (EditPage::internalAttemptSave): the page as it is now
  function save(req, res, params, fetched) {
    const page = site.pages[params.title];
    let text = params.text;
    if (page) {
      // EditPage: wpEdittime is basetimestamp when it is sent, and only
      // without baserevid the page's own time (no conflict then)
      const edittime = params.basetimestamp || (params.baserevid ? null : page.timestamp);
      const conflict = (edittime !== null && edittime !== page.timestamp) ||
        (params.baserevid !== undefined && Number(params.baserevid) !== page.revid);
      // With edittime, a change by the same account since is no conflict
      // (userWasLastToEdit): the edit overwrites it
      const suppressed = conflict && edittime && page.user === site.username;
      if (conflict && !suppressed) {
        // EditPage::mergeChangesIntoContent: the edit and the current text,
        // both from the base (editRevId)
        const merged = merge3(textOf(Number(params.baserevid)), params.text, page.text);
        if (merged === null) {
          fail(res, 'editconflict', 'Edit conflict.');
          return;
        }
        text = merged;
      }
    }
    if (page && page.text === text) {
      // A null edit: nothing saved, not listed in `edits`. ApiEditPage
      // answers nochange when the page's latest is the one it loaded, else
      // that one as oldrevid and the latest as newrevid
      if (page.revid === fetched) {
        json(res, 200, { edit: { result: 'Success', pageid: 1, title: params.title, contentmodel: 'wikitext', nochange: true } });
      } else {
        json(res, 200, { edit: { result: 'Success', pageid: 1, title: params.title, contentmodel: 'wikitext', oldrevid: fetched, newrevid: page.revid, newtimestamp: page.timestamp } });
      }
      return;
    }
    const revid = site.nextRevId++;
    const timestamp = new Date(Date.UTC(2026, 11, 7, 10, 0, site.edits.length)).toISOString().replace(/\.\d+Z$/, 'Z');
    replace(params.title, { revid, timestamp, text, user: site.username });
    site.edits.push(params);
    if (site.cutAfterSave) {
      // Saved, but the answer never comes
      site.cutAfterSave = false;
      req.socket.destroy();
      return;
    }
    const answer = site.editAnswer ? site.editAnswer : {
      ...(page ? {} : { new: true }),
      result: 'Success', pageid: 1, title: params.title, contentmodel: 'wikitext',
      oldrevid: fetched, newrevid: revid, newtimestamp: timestamp
    };
    site.editAnswer = null;
    json(res, 200, { edit: answer });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const params = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(body) : url.searchParams);
    site.requests.push({ method: req.method, path: url.pathname, params, auth: bearer(req), userAgent: req.headers['user-agent'] });

    if (site.delayMs && (url.pathname.endsWith('/access_token') || url.pathname === '/w/api.php')) {
      await new Promise(resolve => setTimeout(resolve, site.delayMs));
    }

    if (site.blocked) {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=UTF-8', 'cf-mitigated': 'challenge' });
      res.end('<!DOCTYPE html><html><title>Just a moment...</title></html>');
      return;
    }

    if (url.pathname === '/w/rest.php/oauth2/authorize') {
      if (params.client_id !== site.clientId || params.response_type !== 'code' || params.code_challenge_method !== 'S256' || !params.code_challenge) {
        json(res, 400, { error: 'invalid_request' });
        return;
      }
      const target = new URL(params.redirect_uri);
      target.searchParams.set('state', params.state);
      if (site.deny) {
        target.searchParams.set('error', 'access_denied');
      } else {
        const code = base64url(crypto.randomBytes(16));
        site.codes.set(code, { challenge: params.code_challenge, redirectUri: params.redirect_uri });
        target.searchParams.set('code', code);
      }
      res.writeHead(302, { Location: target.href });
      res.end();
      return;
    }

    if (url.pathname === '/w/rest.php/oauth2/access_token' && req.method === 'POST') {
      if (site.tokenEndpointStatus) {
        json(res, site.tokenEndpointStatus, { messageTranslations: { en: 'Internal error' }, httpCode: site.tokenEndpointStatus });
        return;
      }
      if (params.client_id !== site.clientId) {
        json(res, 401, { error: 'invalid_client', message: 'Client authentication failed' });
        return;
      }
      if (params.grant_type === 'authorization_code') {
        const grant = site.codes.get(params.code);
        site.codes.delete(params.code);
        const challenge = base64url(crypto.createHash('sha256').update(params.code_verifier || '').digest());
        if (!grant || grant.challenge !== challenge || grant.redirectUri !== params.redirect_uri) {
          json(res, 400, { error: 'invalid_grant', message: 'The authorization code is invalid' });
          return;
        }
        json(res, 200, issueTokens());
        return;
      }
      if (params.grant_type === 'refresh_token') {
        if (site.revoked || !site.refreshTokens.has(params.refresh_token)) {
          json(res, 400, { error: 'invalid_grant', message: 'The refresh token is invalid.', hint: 'Token has been revoked' });
          return;
        }
        site.refreshTokens.delete(params.refresh_token);
        site.refreshCount += 1;
        json(res, 200, issueTokens());
        return;
      }
      json(res, 400, { error: 'unsupported_grant_type' });
      return;
    }

    if (url.pathname === '/w/rest.php/oauth2/resource/profile') {
      if (!tokenOk(req)) {
        json(res, 401, { error: 'access_denied', message: 'The resource owner or authorization server denied the request.' });
        return;
      }
      json(res, 200, { sub: 77, username: site.username, editcount: 5, confirmed_email: true, blocked: false, registered: '20200101000000', groups: ['*', 'user'], rights: [], grants: ['basic', 'echo-read-notifications'] });
      return;
    }

    if (url.pathname === '/w/api.php') {
      if (bearer(req) && site.apiRefuses) {
        json(res, 200, { errors: [{ code: 'mwoauth-invalid-authorization-blocked-user', text: 'The authorization headers in your request are for a user that is blocked here.' }] });
        return;
      }
      if (bearer(req) && !tokenOk(req)) {
        json(res, 200, { errors: [{ code: 'mwoauth-invalid-authorization', text: 'The authorization headers in your request are not valid: Invalid access token' }] });
        return;
      }
      if (params.meta === 'notifications') {
        if (!bearer(req)) {
          json(res, 200, { errors: [{ code: 'login-required', text: 'You must be logged in.' }] });
          return;
        }
        const limit = Number(params.notlimit) || 25;
        const counted = list => ({ count: String(list.filter(item => !item.read).length), rawcount: list.filter(item => !item.read).length });
        if (params.notgroupbysection) {
          // As Echo answers: a list per section, each up to the limit
          const sections = {};
          for (const section of (params.notsections || 'alert|message').split('|')) {
            let all = site.notifications.filter(item => (item.section || 'alert') === section);
            if (params[`not${section}unreadfirst`]) {
              all = [...all.filter(item => !item.read), ...all.filter(item => item.read)];
            }
            // Continued from an offset, as Echo continues from a position
            const from = Number(params[`not${section}continue`]) || 0;
            const list = all.slice(from, from + limit);
            sections[section] = { list, continue: from + limit < all.length ? String(from + limit) : null, ...counted(list) };
          }
          const all = Object.values(sections).flatMap(section => section.list);
          json(res, 200, { batchcomplete: true, query: { notifications: { ...sections, ...counted(all) } } });
          return;
        }
        const list = site.notifications.slice(0, limit);
        json(res, 200, { batchcomplete: true, query: { notifications: { list, ...counted(list) } } });
        return;
      }
      if (params.meta === 'tokens') {
        // Anonymous users get the empty token, which edits nothing
        json(res, 200, { batchcomplete: true, query: { tokens: { csrftoken: bearer(req) ? site.csrfToken : '+\\' } } });
        return;
      }
      if (params.prop === 'revisions' && params.revids) {
        const wanted = (params.rvprop || 'ids|timestamp').split('|');
        const pages = [];
        const badrevids = {};
        for (const id of params.revids.split('|').map(Number)) {
          const revision = revisionOf(id);
          if (!revision) {
            badrevids[id] = { revid: id, missing: true };
            continue;
          }
          pages.push({ pageid: 1, ns: 0, title: revision.title, revisions: [{ revid: id, parentid: revision.parentid, timestamp: revision.timestamp, ...(wanted.includes('sha1') ? { sha1: sha1(revision.text) } : {}) }] });
        }
        json(res, 200, { batchcomplete: true, query: { ...(Object.keys(badrevids).length ? { badrevids } : {}), pages } });
        return;
      }
      if (params.prop === 'revisions' && params.titles) {
        const pages = params.titles.split('|').map(title => {
          if (/[[\]{}|#<>]/.test(title)) {
            return { title, invalidreason: 'The requested page title contains invalid characters.', invalid: true };
          }
          const page = site.pages[title];
          const wanted = (params.rvprop || 'ids|timestamp').split('|');
          return page
            ? { pageid: 1, ns: 0, title, revisions: [{ revid: page.revid, parentid: page.parentid || 0, timestamp: page.timestamp, ...(wanted.includes('sha1') ? { sha1: sha1(page.text) } : {}) }] }
            : { ns: 0, title, missing: true };
        });
        json(res, 200, { batchcomplete: true, query: { pages } });
        return;
      }
      if (params.export && params.titles && params.action === 'query') {
        if (site.exportFails > 0) {
          site.exportFails -= 1;
          json(res, 200, { errors: [{ code: 'internal_api_error_DBQueryError', text: 'A database query error has occurred.', module: 'query' }] });
          return;
        }
        json(res, 200, { batchcomplete: true, query: { pages: [], export: exportXml(params.titles.split('|')) } });
        return;
      }
      if (params.action === 'edit' && req.method === 'POST') {
        edit(req, res, params);
        return;
      }
      json(res, 200, { errors: [{ code: 'badvalue', text: 'Unrecognized value' }] });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html>Not found</html>');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  site.url = `http://127.0.0.1:${server.address().port}`;
  site.close = () => new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return site;
}

module.exports = { startFakeSite };
