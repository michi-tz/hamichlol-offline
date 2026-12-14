// The app-managed settings file (src/wiki-settings.js): what it contains, how
// LocalSettings.php includes it, and that rewriting it is idempotent and never
// fights the user's own edits.

const { describe, it, beforeEach, afterEach } = require('mocha');
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');

const { makeTempDir, removeDir } = require('./helpers');
const wikiSettings = require('../src/wiki-settings');

const { SETTINGS_FILE, SCHEMA_STAMP_FILE, buildSettings, addInclude, writeSettings, writeSchemaStamp, readSchemaStamp } = wikiSettings;

// As install.php writes it, shortened
const INSTALLED_SETTINGS = [
  '<?php',
  '$wgSitename = "המכלול אופליין";',
  '$wgMetaNamespace = "המכלול_אופליין";',
  '$wgLocaltimezone = "UTC";',
  "wfLoadSkin( 'Vector' );",
  ''
].join('\n');

describe('App-managed wiki settings', function() {
  let mw;

  // A MediaWiki tree with the given bundled extensions
  function tree(extensions) {
    for (const name of extensions) {
      fs.mkdirSync(path.join(mw, 'extensions', name), { recursive: true });
      fs.writeFileSync(path.join(mw, 'extensions', name, 'extension.json'), '{}');
    }
    fs.writeFileSync(path.join(mw, 'LocalSettings.php'), INSTALLED_SETTINGS);
  }

  const localSettings = () => fs.readFileSync(path.join(mw, 'LocalSettings.php'), 'utf8');
  const settingsFile = () => fs.readFileSync(path.join(mw, SETTINGS_FILE), 'utf8');
  const loaded = source => [...(/wfLoadExtensions\( \[([^\]]*)\]/.exec(source)[1]).matchAll(/'([^']+)'/g)].map(match => match[1]);

  beforeEach(function() {
    mw = makeTempDir('settings');
  });

  afterEach(function() {
    removeDir(mw);
  });

  describe('Content', function() {
    it('should load the enabled extensions that the MediaWiki tree has, and only those', function() {
      tree(['Cite', 'Scribunto', 'ParserFunctions', 'Echo', 'AbuseFilter']);

      // In the order of the list, without extensions the app leaves off
      expect(loaded(buildSettings(mw))).to.deep.equal(['ParserFunctions', 'Scribunto', 'Cite']);
    });

    it('should load every extension of the list from a full release', function() {
      tree([...wikiSettings.EXTENSIONS, 'Echo', 'Thanks', 'Linter']);

      expect(loaded(buildSettings(mw))).to.deep.equal(wikiSettings.EXTENSIONS);
    });

    it('should enable the downloaded TwoColConflict for everyone, only when it is there', function() {
      tree(['Cite']);
      const without = buildSettings(mw);
      expect(without).not.to.include("wfLoadExtension( 'TwoColConflict' )");

      tree(['Cite', 'TwoColConflict']);
      const withIt = buildSettings(mw);
      // Not in the list of the release's extensions
      expect(loaded(withIt)).to.deep.equal(['Cite']);
      expect(withIt).to.include("wfLoadExtension( 'TwoColConflict' );\n$wgTwoColConflictBetaFeature = false;");
      // Which conflict screen the wiki shows: as the file written says
      expect(wikiSettings.loadsDownloadedExtension(mw, 'TwoColConflict')).to.be.false;
      writeSettings(mw);
      expect(wikiSettings.loadsDownloadedExtension(mw, 'TwoColConflict')).to.be.true;
    });

    it('should keep the downloaded extensions out of what needs update.php, so they never cost a database copy nor block synchronisation', function() {
      tree(['Cite']);
      const without = buildSettings(mw);
      writeSettings(mw);
      writeSchemaStamp(mw, wikiSettings.settingsHash(without));
      // TwoColConflict downloaded in the background
      tree(['TwoColConflict']);
      const withIt = buildSettings(mw);
      expect(withIt).to.include("wfLoadExtension( 'TwoColConflict' );");
      expect(wikiSettings.settingsHash(withIt)).to.equal(wikiSettings.settingsHash(without));
      expect(wikiSettings.planSettings(mw).schemaUpToDate).to.be.true;
      // The rest still counts
      expect(wikiSettings.settingsHash(withIt.replace('$wgMaxArticleSize = 30000;', '$wgMaxArticleSize = 1;'))).not.to.equal(wikiSettings.settingsHash(withIt));
    });

    it('should keep the hooks of a resolution out of what needs update.php: their wording changes, and settings written before hash the same', function() {
      tree(['Cite', 'TwoColConflict']);
      const source = buildSettings(mw);
      const start = source.indexOf('## Resolving a conflict in the local edit page');
      const end = source.indexOf('## End of resolving a conflict');
      expect(start).to.be.above(0);
      expect(end).to.be.above(start);
      expect(source.slice(start, end)).to.include("$wgHooks['ArticleUpdateBeforeRedirect']");
      // Hashed as the lines that stood there in the app's commit 8d8f433
      // (13 December 2026), so a wiki updated for those needs no update.php
      const before = [
        '## Resolving a conflict: the app posts the edit form with the field hamichlolResolve.',
        '## No VisualEditor there: its switch would take the text box into an editor that saves',
        '## over the current revision, without the three-way merge the form makes.',
        "$wgHooks['VisualEditorBeforeEditor'][] = static function () {",
        "\treturn !\\MediaWiki\\Context\\RequestContext::getMain()->getRequest()->getCheck( 'hamichlolResolve' );",
        '};',
        '# The field goes on in the form, through the conflict screen to the save',
        "$wgHooks['EditPage::showEditForm:fields'][] = static function ( $editPage, $output ) {",
        "\tif ( $output->getRequest()->getCheck( 'hamichlolResolve' ) ) {",
        "\t\t$output->addHTML( \\MediaWiki\\Html\\Html::hidden( 'hamichlolResolve', '1' ) );",
        '\t}',
        '};'
      ].join('\n');
      const downloaded = /## Not in the release archive[\s\S]*?## End of the downloaded extensions\n\n/;
      const asBefore = source.replace(downloaded, '').slice(0, source.replace(downloaded, '').indexOf('## Resolving a conflict in the local edit page')) + before +
        source.replace(downloaded, '').slice(source.replace(downloaded, '').indexOf('## End of resolving a conflict') + '## End of resolving a conflict'.length);
      expect(wikiSettings.settingsHash(source)).to.equal(require('crypto').createHash('sha256').update(asBefore).digest('hex'));
      // Another wording: the same
      expect(wikiSettings.settingsHash(source.replace('עדיין לא נשמר דבר', 'שום דבר לא נשמר'))).to.equal(wikiSettings.settingsHash(source));
    });

    it('should keep VisualEditor off the edit form the app posts to resolve a conflict, through to the save', function() {
      tree(['VisualEditor']);
      const source = buildSettings(mw);
      expect(wikiSettings.RESOLVE_FIELD).to.equal('hamichlolResolve');
      expect(source).to.include("$wgHooks['VisualEditorBeforeEditor'][] = static function () use ( $hamichlolResolving ) {")
        .and.to.include("return !$hamichlolResolving( \\MediaWiki\\Context\\RequestContext::getMain()->getRequest() );")
        .and.to.include("$wgHooks['EditPage::showEditForm:fields'][]")
        // The kind of resolution and the one-time code, carried on; the
        // field of the first post, not
        .and.to.include("Html::hidden( 'hamichlolResolve', $mode )")
        .and.to.include("Html::hidden( 'hamichlolNonce', $output->getRequest()->getVal( 'hamichlolNonce' ) )");
      expect(source).not.to.include("Html::hidden( 'hamichlolResolveFirst'");
      // Only on the app's requests: posted, with a well-formed code
      expect(source).to.include("return $request->wasPosted() && $request->getCheck( 'hamichlolResolve' )\n\t\t&& preg_match( '/^[0-9a-f]{32}$/D', (string)$request->getVal( 'hamichlolNonce', '' ) ) === 1;");
    });

    it('should switch off TwoColConflict\'s suggested resolution of talk pages, which the notice does not describe', function() {
      tree(['TwoColConflict']);
      expect(buildSettings(mw)).to.include('$wgTwoColConflictSuggestResolution = false;');
    });

    // Their effect on a real MediaWiki: the system test (real-software.system.js)
    it('should hold back a merge on the first post, explain the screens, and offer to save and upload', function() {
      tree([]);
      const source = buildSettings(mw);
      const hook = name => {
        const start = source.indexOf(`$wgHooks['${name}'][]`);
        expect(start, name).to.not.equal(-1);
        return source.slice(start, source.indexOf('\n};', start));
      };
      // After a merge that succeeded, only with the field of the first post
      expect(hook('EditFilterMergedContent')).to.include("getCheck( 'hamichlolResolveFirst' )").and.to.include('return false;')
        .and.to.include(`RawMessage( '${wikiSettings.RESOLVE_TEXTS.held}' )`);
      // A notice by screen, not with the message of the merge held back
      const notice = hook('EditPage::showEditForm:initial');
      expect(notice).to.include('$editPage->isConflict').and.to.include("$GLOBALS['hamichlolResolveHeld']")
        .and.to.include("getService( 'TwoColConflictContext' )").and.to.include('editFormPageTop .=');
      const html = text => text.replace(/"/g, '&#34;');
      for (const name of ['twoColumns', 'replace', 'core', 'merge', 'overwrite']) {
        expect(notice, name).to.include(`'${html(wikiSettings.RESOLVE_TEXTS[name])}'`);
      }
      // Only the software's own scripts and styles on the app's forms
      expect(notice).to.include('reduceAllowedModules( \\MediaWiki\\ResourceLoader\\Module::TYPE_SCRIPTS, \\MediaWiki\\ResourceLoader\\Module::ORIGIN_CORE_INDIVIDUAL )')
        .and.to.include('reduceAllowedModules( \\MediaWiki\\ResourceLoader\\Module::TYPE_STYLES, \\MediaWiki\\ResourceLoader\\Module::ORIGIN_CORE_INDIVIDUAL )');
      // The second button, right after "save", on forms of a resolution alone
      expect(hook('EditPageBeforeEditButtons')).to.include('$hamichlolResolving( $editPage->getContext()->getRequest() )').and.to.include("'name' => 'hamichlolUpload'")
        .and.to.include("'label' => 'שמירה והעלאה לאתר'").and.to.include("if ( $key === 'save' )");
      // The code and the revision saved, in the parameter of the button saved
      // with; never what the request asks to add to the address
      expect(hook('ArticleUpdateBeforeRedirect')).to.include("getCheck( 'hamichlolUpload' )").and.to.include("? 'hamichlolUploaded' : 'hamichlolSaved'")
        .and.to.include("$GLOBALS['hamichlolSavedRevision']");
      expect(hook('RevisionFromEditComplete')).to.include("$GLOBALS['hamichlolSavedRevision'] = $revisionRecord->getId();")
        .and.to.not.include('hamichlolUpload');
      // Dropped from every save, not by what it holds: a filter on its text
      // missed the parameter percent-encoded (the review of 7e7bcb2)
      const attempt = hook('EditPage::attemptSave');
      expect(attempt).to.include("->unsetVal( 'wpExtraQueryRedirect' );");
      expect(attempt).to.not.match(/\bif\b|hamichlolResolving|str_contains/);
      expect(hook('APIQuerySiteInfoGeneralInfo')).to.include("$results['hamichlolresolve'] = 3;");
      // Plain Hebrew; each says what the two buttons do
      for (const [name, text] of Object.entries(wikiSettings.RESOLVE_TEXTS)) {
        expect(text, name).to.include('"שמירה והעלאה לאתר"').and.to.include('כפתור השמירה הרגיל');
        // The app asks before it uploads (the planner's decision after the
        // review of 7e7bcb2)
        expect(text, name).to.include('האפליקציה שואלת').and.to.not.include('בלי שאלה');
      }
    });

    // Its effect on a real MediaWiki, with TwoColConflict and without: the
    // system test (real-software.system.js)
    it('should answer with the user\'s text against the site\'s where MediaWiki would show its own conflict screen, and name the form in the address after the save', function() {
      tree([]);
      const source = buildSettings(mw);
      const hook = name => {
        const start = source.indexOf(`$wgHooks['${name}'][]`);
        expect(start, name).to.not.equal(-1);
        return source.slice(start, source.indexOf('\n};', start));
      };
      // Through the conflict screen's own extension point, where
      // TwoColConflict's screen is not shown; MediaWiki's own only where
      // another extension has the screen
      const initial = hook('EditPage::showEditForm:initial');
      expect(initial).to.include('$hamichlolReplaceScreen( $editPage );').and.to.include("[ $kind, $text ] = [ 'replace', ")
        .and.to.include("[ $kind, $text ] = [ 'columns', ").and.to.include('catch ( \\Wikimedia\\Assert\\PreconditionException $e )')
        .and.to.include("$GLOBALS['hamichlolResolveShown'] = $kind;");
      const helper = source.slice(source.indexOf('$hamichlolReplaceScreen = static function'), source.indexOf('\n};', source.indexOf('$hamichlolReplaceScreen = static function')));
      expect(helper).to.include('$editPage->setEditConflictHelperFactory(').and.to.include('extends \\MediaWiki\\EditPage\\TextConflictHelper')
        // The box: the user's text; above it the differences from the current text
        .and.to.include('$this->storedversion = $this->yourtext;').and.to.include('$engine->setContent( $make( $this->storedversion ), $make( $this->yourtext ) );')
        .and.to.include('public function showEditFormTextAfterFooters(): void {\n\t\t\t}');
      // The kind goes on in the form, as the screen shown makes it
      expect(hook('EditPage::showEditForm:fields')).to.include("$mode = $GLOBALS['hamichlolResolveShown'] ?? $hamichlolResolveKind( $output->getRequest() );");
      expect(source).to.include("return in_array( $kind, [ 'overwrite', 'replace', 'columns' ], true ) ? $kind : '1';");
      // ... and to the address after a save, a merge too, with either button:
      // the kind of a save with "save" is kept for a later upload from the
      // screen (the review of d4bfadd)
      const redirect = hook('ArticleUpdateBeforeRedirect');
      expect(redirect).to.include("$value .= '-' . ( $hamichlolResolveKind( $request ) === '1' ? 'merge' : $hamichlolResolveKind( $request ) );")
        .and.to.include("$param = $request->getCheck( 'hamichlolUpload' ) ? 'hamichlolUploaded' : 'hamichlolSaved';")
        .and.to.include("$param . '=' . $value");
      expect(redirect.slice(0, redirect.indexOf('return;'))).to.not.include('hamichlolUpload');
      const pattern = wikiSettings.RESOLVE_UPLOADED_PATTERN;
      const code = 'f'.repeat(32);
      expect([...pattern.exec(`${code}.17-replace`)].slice(1)).to.deep.equal([code, '17', 'replace']);
      expect([...pattern.exec(`${code}-columns`)].slice(1)).to.deep.equal([code, undefined, 'columns']);
      expect([...pattern.exec(`${code}.17-merge`)].slice(1)).to.deep.equal([code, '17', 'merge']);
      // Hooks of version 2 named no kind: taken, as a kind not known
      expect([...pattern.exec(`${code}.17`)].slice(1)).to.deep.equal([code, '17', undefined]);
      for (const wrong of [`${code}.17-1`, `${code}.17-unknown`, `${code}.17-`, `${code}.17-replace-columns`, `${code}-replace.17`]) {
        expect(pattern.test(wrong), wrong).to.be.false;
      }
      // What the screen says: the box, the differences, and that saving
      // replaces the site's text (the owner's decision, 14 December 2026)
      expect(wikiSettings.RESOLVE_TEXTS.replace).to.include('בתיבה נמצא הטקסט שלכם')
        // True on a preview too, which shows no differences
        .and.to.include('מוצגים מעל התיבה כשהמסך הזה נפתח, ובכל לחיצה על "הצגת שינויים"')
        .and.to.include('יחליף את הטקסט שבאתר').and.to.include('אם להחליף גם את הטקסט שבאתר');
      expect(wikiSettings.RESOLVE_TEXTS.replace).to.not.include('ההבדלים שמעליה');
    });

    it('should post a merge as a save attempt with the token, and an overwrite as "show changes"', function() {
      const nonce = 'a'.repeat(32);
      const merge = wikiSettings.resolveFormFields({ text: 'טקסט', summary: 'תקציר', editRevId: 7, againstCurrent: false, token: 'abc+\\', nonce });
      expect(merge).to.deep.equal({
        wpTextbox1: 'טקסט', wpSummary: 'תקציר', editRevId: '7', wpSave: '1', hamichlolResolve: '1', hamichlolResolveFirst: '1', wpEditToken: 'abc+\\',
        hamichlolNonce: nonce, wpUnicodeCheck: 'ℳ𝒲♥𝓊𝓃𝒾𝒸ℴ𝒹ℯ', wpUltimateParam: '1'
      });
      expect(Object.keys(merge).pop()).to.equal('wpUltimateParam');
      expect(wikiSettings.resolveFormFields({ text: 'טקסט', summary: '', editRevId: 7, againstCurrent: false, token: null, nonce })).to.not.have.property('wpEditToken');
      // The hooks not loaded: the changes first, the save the user's own
      expect(wikiSettings.resolveFormFields({ text: 'טקסט', summary: '', editRevId: 7, againstCurrent: false, token: 'abc+\\', nonce, saveFirst: false })).to.deep.equal({
        wpTextbox1: 'טקסט', wpSummary: '', editRevId: '7', wpDiff: '1', hamichlolResolve: '1', hamichlolNonce: nonce, wpUnicodeCheck: 'ℳ𝒲♥𝓊𝓃𝒾𝒸ℴ𝒹ℯ', wpUltimateParam: '1'
      });
      const overwrite = wikiSettings.resolveFormFields({ text: 'טקסט', summary: '', editRevId: 8, againstCurrent: true, token: 'abc+\\', nonce });
      expect(overwrite).to.deep.equal({
        wpTextbox1: 'טקסט', wpSummary: '', editRevId: '8', wpDiff: '1', hamichlolResolve: 'overwrite', hamichlolNonce: nonce, wpUnicodeCheck: 'ℳ𝒲♥𝓊𝓃𝒾𝒸ℴ𝒹ℯ', wpUltimateParam: '1'
      });
    });

    it('should leave CodeEditor off without WikiEditor, which it needs', function() {
      tree(['CodeEditor', 'Scribunto']);

      expect(loaded(buildSettings(mw))).to.deep.equal(['Scribunto']);
    });

    it('should name namespace 4 as on the site and keep the installed name as an alias', function() {
      tree([]);
      const source = buildSettings(mw);

      expect(source).to.include("$wgMetaNamespace = 'המכלול';");
      // The name install.php derived from the site name, as written or as MediaWiki derives it
      expect(source).to.include('$wgMetaNamespace ?: str_replace( \' \', \'_\', $wgSitename )');
      expect(source).to.include('$wgNamespaceAliases[$hamichlolOldProjectNamespace] = NS_PROJECT;');
    });

    it('should define the site\'s own namespaces with subpages, and its aliases', function() {
      tree([]);
      const source = buildSettings(mw);

      for (const [id, name] of Object.entries({ 3000: 'טיוטה', 3001: 'שיחת_טיוטה', 4000: 'פורטל', 4001: 'שיחת_פורטל', 5000: 'תיקון', 5001: 'שיחת_תיקון' })) {
        expect(source).to.include(`$wgExtraNamespaces[${id}] = '${name}';`);
        expect(source).to.include(`$wgNamespacesWithSubpages[${id}] = true;`);
      }
      expect(source).to.include("'מכ' => 4,");
      expect(source).to.include("'Image_talk' => 7,");
      expect(source).to.include("'פ' => 4000,");
      // The user's own aliases win over the app's
      expect(source).to.include('] + $wgNamespaceAliases;');
    });

    it('should set what changes how a page of the site parses or looks', function() {
      tree([]);
      const source = buildSettings(mw);

      expect(source).to.include("$wgLocaltimezone = 'Asia/Jerusalem';");
      expect(source).to.include("$wgExternalLinkTarget = '_blank';");
      expect(source).to.include('$wgMaxArticleSize = 30000;');
      expect(source).to.include('$wgPFEnableStringFunctions = false;');
      expect(source).to.include('$wgUseInstantCommons = false;');
      expect(source).to.include("$wgDefaultUserOptions['math'] = 'native';");
    });

    it('should depend on nothing but the tree, so it is the same every time', function() {
      tree(['Cite']);

      expect(buildSettings(mw)).to.equal(buildSettings(mw));
    });
  });

  describe('Including it from LocalSettings.php', function() {
    it('should add the include line once, at the end, after the user\'s settings', function() {
      const once = addInclude(INSTALLED_SETTINGS);

      expect(once.startsWith(INSTALLED_SETTINGS.trimEnd())).to.be.true;
      expect(once.trimEnd().split('\n').pop()).to.equal(`require_once "$IP/${SETTINGS_FILE}";`);
      expect(addInclude(once)).to.equal(once);
    });

    it('should not add it again when the user switched it off', function() {
      const switchedOff = addInclude(INSTALLED_SETTINGS).replace('require_once', '# require_once');

      expect(addInclude(switchedOff)).to.equal(switchedOff);
    });

    it('should keep settings the user added after it', function() {
      const edited = `${addInclude(INSTALLED_SETTINGS)}$wgDefaultSkin = 'timeless';\n`;

      expect(addInclude(edited)).to.equal(edited);
    });
  });

  describe('Writing the files', function() {
    it('should write the settings file and include it on a fresh wiki', function() {
      tree(['Cite']);

      const result = writeSettings(mw);

      expect(settingsFile()).to.equal(buildSettings(mw));
      expect(localSettings()).to.equal(addInclude(INSTALLED_SETTINGS));
      // update.php has not run for it yet
      expect(result).to.deep.equal({ hash: wikiSettings.settingsHash(settingsFile()), schemaUpToDate: false });
      expect(fs.existsSync(path.join(mw, SCHEMA_STAMP_FILE))).to.be.false;
    });

    it('should change nothing when written again', function() {
      tree(['Cite']);
      const first = writeSettings(mw);
      writeSchemaStamp(mw, first.hash);
      const before = { local: localSettings(), settings: settingsFile(), mtime: fs.statSync(path.join(mw, SETTINGS_FILE)).mtimeMs };

      const second = writeSettings(mw);

      expect(second).to.deep.equal({ hash: first.hash, schemaUpToDate: true });
      expect(localSettings()).to.equal(before.local);
      expect(settingsFile()).to.equal(before.settings);
      expect(fs.statSync(path.join(mw, SETTINGS_FILE)).mtimeMs).to.equal(before.mtime);
    });

    it('should ask for the schema update again when the settings change', function() {
      tree(['Cite']);
      writeSchemaStamp(mw, writeSettings(mw).hash);
      // E.g. a new release of MediaWiki or of the app enables another extension
      tree(['Scribunto']);

      const result = writeSettings(mw);

      expect(result.schemaUpToDate).to.be.false;
      expect(loaded(settingsFile())).to.deep.equal(['Scribunto', 'Cite']);
    });

    it('should move the time of LocalSettings.php when the settings change, so cached pages go', function() {
      tree(['Cite']);
      writeSettings(mw);
      const local = path.join(mw, 'LocalSettings.php');
      const past = new Date(Date.now() - 60 * 60 * 1000);
      fs.utimesSync(local, past, past);
      const before = fs.statSync(local).mtimeMs;

      writeSettings(mw);
      expect(fs.statSync(local).mtimeMs).to.equal(before);

      tree(['Scribunto']);
      writeSettings(mw);
      expect(fs.statSync(local).mtimeMs).to.be.above(before);
    });

    it('should replace a settings file the user edited', function() {
      tree(['Cite']);
      writeSettings(mw);
      fs.appendFileSync(path.join(mw, SETTINGS_FILE), "$wgSomething = 'edited';\n");

      writeSettings(mw);

      expect(settingsFile()).to.equal(buildSettings(mw));
    });

    it('should keep the user\'s own changes to LocalSettings.php', function() {
      tree(['Cite']);
      writeSettings(mw);
      const edited = `${localSettings()}$wgDefaultSkin = 'timeless';\n`;
      fs.writeFileSync(path.join(mw, 'LocalSettings.php'), edited);

      writeSettings(mw);

      expect(localSettings()).to.equal(edited);
    });

    it('should treat a damaged schema stamp as missing', function() {
      tree([]);
      fs.writeFileSync(path.join(mw, SCHEMA_STAMP_FILE), '{"settings": 4');

      expect(readSchemaStamp(mw)).to.be.null;
      expect(writeSettings(mw).schemaUpToDate).to.be.false;
    });

    it('should tell what it would write without writing anything', function() {
      tree(['Cite']);

      const plan = wikiSettings.planSettings(mw);

      expect(fs.existsSync(path.join(mw, SETTINGS_FILE))).to.be.false;
      expect(localSettings()).to.equal(INSTALLED_SETTINGS);
      expect(plan).to.deep.equal(writeSettings(mw));
    });

    it('should make the programs the extensions run executable again', function() {
      if (process.platform === 'win32') {
        this.skip(); // no executable bit
      }
      tree([]);
      const lua = path.join(mw, wikiSettings.BUNDLED_PROGRAMS[0]);
      fs.mkdirSync(path.dirname(lua), { recursive: true });
      // As adm-zip extracts it
      fs.writeFileSync(lua, 'binary');
      fs.chmodSync(lua, 0o644);

      writeSettings(mw);

      expect(fs.statSync(lua).mode & 0o777).to.equal(0o755);
    });
  });

  // What a failed schema update puts back (server-manager's syncWikiSettings)
  describe('Going back after a failed update', function() {
    const { removeInclude, previousFiles, restoreFiles, readSchemaFailure, writeSchemaFailure, clearSchemaFailure, SCHEMA_FAILURE_FILE } = wikiSettings;
    const exists = name => fs.existsSync(path.join(mw, name));

    it('should take out exactly the include block it added', function() {
      const included = addInclude(INSTALLED_SETTINGS);
      expect(removeInclude(included)).to.equal(INSTALLED_SETTINGS);
      // With the user's own settings after it
      expect(removeInclude(`${included}$wgDefaultSkin = 'timeless';\n`)).to.equal(`${INSTALLED_SETTINGS}$wgDefaultSkin = 'timeless';\n`);
      // Nothing to take out
      expect(removeInclude(INSTALLED_SETTINGS)).to.equal(INSTALLED_SETTINGS);
      // Changed by the user: not guessed at
      expect(removeInclude(included.replace('require_once', '# require_once'))).to.be.null;
      expect(removeInclude(`${included}require_once "$IP/${SETTINGS_FILE}";\n`)).to.be.null;
    });

    it('should go back to the previous settings once an update has succeeded for them', function() {
      tree(['Cite']);
      writeSchemaStamp(mw, writeSettings(mw).hash);
      const before = { local: localSettings(), settings: settingsFile(), stamp: fs.readFileSync(path.join(mw, SCHEMA_STAMP_FILE), 'utf8') };
      const previous = previousFiles(mw);

      tree(['Cite', 'Scribunto']);
      writeSchemaStamp(mw, writeSettings(mw).hash);
      restoreFiles(mw, previous);

      expect(localSettings()).to.equal(before.local);
      expect(settingsFile()).to.equal(before.settings);
      expect(fs.readFileSync(path.join(mw, SCHEMA_STAMP_FILE), 'utf8')).to.equal(before.stamp);
    });

    it('should go back to the wiki without the app\'s settings when no update ever succeeded', function() {
      tree(['Cite']);
      // As installMediaWiki leaves it
      writeSettings(mw);
      const previous = previousFiles(mw);

      writeSchemaStamp(mw, writeSettings(mw).hash);
      restoreFiles(mw, previous);
      restoreFiles(mw, previous); // can be repeated

      expect(localSettings()).to.equal(INSTALLED_SETTINGS);
      expect(exists(SETTINGS_FILE)).to.be.false;
      expect(exists(SCHEMA_STAMP_FILE)).to.be.false;
    });

    it('should keep an include line the user changed, and the file it may include', function() {
      tree(['Cite']);
      writeSettings(mw);
      const edited = localSettings().replace('require_once', '# require_once');
      fs.writeFileSync(path.join(mw, 'LocalSettings.php'), edited);
      const previous = previousFiles(mw);

      restoreFiles(mw, previous);

      expect(localSettings()).to.equal(edited);
      expect(exists(SETTINGS_FILE)).to.be.true;
    });

    it('should record a failure, keeping the time sync has been blocked since', function() {
      tree([]);
      expect(readSchemaFailure(mw)).to.be.null;

      writeSchemaFailure(mw, 'aaa', 'first', new Date('2026-11-01T10:00:00Z'));
      writeSchemaFailure(mw, 'bbb', 'second', new Date('2026-11-05T10:00:00Z'));

      expect(readSchemaFailure(mw)).to.deep.equal({
        settings: 'bbb', since: '2026-11-01T10:00:00.000Z', failedAt: '2026-11-05T10:00:00.000Z', error: 'second'
      });
      clearSchemaFailure(mw);
      expect(readSchemaFailure(mw)).to.be.null;
    });

    it('should take a damaged failure record as a failure of no particular settings', function() {
      tree([]);
      fs.writeFileSync(path.join(mw, SCHEMA_FAILURE_FILE), '{"settings": ');

      expect(readSchemaFailure(mw)).to.include({ settings: null });
    });
  });
describe('Starting Lua on Windows', function() {
    const { LUA_INTERPRETER_FILE, fixWindowsLuaLaunch } = wikiSettings;
    // The part of Scribunto's LuaStandaloneInterpreter.php that matters, as released
    const ORIGINAL = [
      '<?php',
      "\t\tif ( php_uname( 's' ) == 'Windows NT' ) {",
      "\t\t\t// PHP's invokation of cmd.exe in proc_open() is broken:",
      "\t\t\t$cmd = '\"' . $cmd . '\"';",
      '\t\t}',
      ''
    ].join('\r\n');
    const interpreter = () => path.join(mw, LUA_INTERPRETER_FILE);
    const write = content => {
      fs.mkdirSync(path.dirname(interpreter()), { recursive: true });
      fs.writeFileSync(interpreter(), content);
    };
    const read = () => fs.readFileSync(interpreter(), 'utf8');

    it('should remove the extra quotes around the command', function() {
      write(ORIGINAL);

      expect(fixWindowsLuaLaunch(mw, 'win32')).to.equal('fixed');

      const fixed = read();
      expect(fixed).to.not.include(`$cmd = '"' . $cmd . '"';`);
      expect(fixed).to.include('hamichlol-offline');
      // Everything else, line endings included, is as it was
      expect(fixed.split('\r\n')).to.have.length(ORIGINAL.split('\r\n').length);
      expect(fixed).to.include("if ( php_uname( 's' ) == 'Windows NT' ) {");
    });

    it('should change nothing the second time', function() {
      write(ORIGINAL);
      fixWindowsLuaLaunch(mw, 'win32');
      const once = read();

      expect(fixWindowsLuaLaunch(mw, 'win32')).to.equal('already-fixed');
      expect(read()).to.equal(once);
    });

    it('should leave the file alone on other systems', function() {
      write(ORIGINAL);

      expect(fixWindowsLuaLaunch(mw, 'linux')).to.equal('not-needed');
      expect(fixWindowsLuaLaunch(mw, 'darwin')).to.equal('not-needed');
      expect(read()).to.equal(ORIGINAL);
    });

    it('should leave a Scribunto that changed as it is', function() {
      const changed = ORIGINAL.replace(`$cmd = '"' . $cmd . '"';`, '$cmd = wrapForCmd( $cmd );');
      const twice = ORIGINAL.replace('\t\t}', `\t\t\t$cmd = '"' . $cmd . '"';\r\n\t\t}`);
      for (const content of [changed, twice]) {
        write(content);
        expect(fixWindowsLuaLaunch(mw, 'win32')).to.equal('unrecognised');
        expect(read()).to.equal(content);
      }
    });

    it('should report a file it cannot write instead of throwing', function() {
      write(ORIGINAL);
      // The file is written aside first; a folder in that place makes it fail
      fs.mkdirSync(`${interpreter()}.tmp`);

      expect(fixWindowsLuaLaunch(mw, 'win32')).to.equal('failed');
      expect(read()).to.equal(ORIGINAL);
    });

    it('should do nothing without Scribunto', function() {
      expect(fixWindowsLuaLaunch(mw, 'win32')).to.equal('no-scribunto');
      expect(fs.existsSync(interpreter())).to.be.false;
    });

    it('should be applied whenever the settings are written', function() {
      if (process.platform !== 'win32') {
        this.skip();
      }
      tree(['Scribunto']);
      write(ORIGINAL);

      writeSettings(mw);

      expect(read()).to.not.include(`$cmd = '"' . $cmd . '"';`);
    });
  });
});
