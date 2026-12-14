// Extensions and site settings of the local wiki, managed by the app.
//
// The app owns one file in the MediaWiki folder, HamichlolSettings.php, and
// rewrites it whenever its content should change (a new version of the app, a
// new MediaWiki release). LocalSettings.php, which belongs to the user, only
// gets one line that includes it, added once at the end. The user's own
// settings are never rewritten:
//   - a setting the user puts after that line overrides the app's
//   - commenting the line out (or removing it while leaving the file name in a
//     comment) switches the app's settings off; the line is never added again
//     while the file name appears anywhere in LocalSettings.php
//
// Goal: pages imported from the Hamichlol site (www.hamichlol.org.il, MediaWiki
// 1.46.2) render as they do there, using only extensions that ship inside the
// MediaWiki release archive. The one exception is TwoColConflict (the owner's
// decision, 8 December 2026), which the app downloads next to MediaWiki (see
// EXTENSION_DOWNLOADS in versions.js) and enables only when it is there.
//
// Extensions that add database tables need update.php: the app runs it when
// the generated file changes (see server-manager's syncWikiSettings), and
// records which content it ran for in SCHEMA_STAMP_FILE. When that update
// fails, the wiki is put back as it was (previousFiles / restoreFiles here, the
// database by server-manager) and SCHEMA_FAILURE_FILE records which content
// failed; while it is there, synchronisation with the site is blocked.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SETTINGS_FILE = 'HamichlolSettings.php';
// The field of the edit form the app posts to resolve a conflict (main.js):
// no VisualEditor on that form. Its value is the kind of resolution: merged
// from the edit's base ('1'), or saved over the current revision
// (RESOLVE_OVERWRITE: where the base is not known)
const RESOLVE_FIELD = 'hamichlolResolve';
const RESOLVE_OVERWRITE = 'overwrite';
// Sent with the first post of a merge alone (the save attempt), and not
// carried on: a merge that succeeds there is held back, with a message,
// instead of being saved before the user saw anything
const RESOLVE_FIRST_FIELD = 'hamichlolResolveFirst';
// The app's one-time code of the resolution (32 hexadecimal digits), carried
// through the form; the button that saves and uploads; and the parameter of
// the address MediaWiki redirects to after a save made with that button
const RESOLVE_NONCE_FIELD = 'hamichlolNonce';
const RESOLVE_UPLOAD_BUTTON = 'hamichlolUpload';
const RESOLVE_UPLOADED_PARAM = 'hamichlolUploaded';

// What the edit page says while a conflict is resolved (Hebrew, plain text).
// The label of the second button, and what each button does
const RESOLVE_UPLOAD_LABEL = 'שמירה והעלאה לאתר';
const RESOLVE_BUTTONS = 'כפתור השמירה הרגיל שומר בוויקי המקומי בלבד, ואחריו נפתח מסך העריכות הממתינות להעלאה; "שמירה והעלאה לאתר" שומר ומעלה את העריכה לאתר מיד, בלי שאלה נוספת.';
const RESOLVE_BUTTONS_OVERWRITE = 'כפתור השמירה הרגיל שומר בוויקי המקומי בלבד, ואחריו נפתח מסך העריכות הממתינות להעלאה; "שמירה והעלאה לאתר" שומר ומחליף מיד גם את הטקסט שבאתר, בלי שאלה נוספת.';
const RESOLVE_TEXTS = {
  // TwoColConflict's screen: a two-way diff of the current text and the
  // user's, every row that differs preselected to the user's (its
  // HtmlSideSelectorComponent), so a save without a choice drops every change
  // of the site, also the ones the user did not touch
  twoColumns: `פתרון התנגשות: המיזוג האוטומטי לא הצליח. בכל שורה שבה הטקסט שבאתר שונה מהטקסט שלכם, בוחרים אחד מהם. מראש מסומן בכל שורה כזו הטקסט שלכם, ולכן שמירה בלי לבחור מוחקת את כל מה שהשתנה באתר בשורות האלה. ${RESOLVE_BUTTONS}`,
  // MediaWiki's own conflict screen: the upper box is the current text, saved
  core: `פתרון התנגשות: המיזוג האוטומטי לא הצליח. התיבה העליונה מכילה את הטקסט שבאתר, והיא מה שיישמר. התיבה התחתונה מכילה את הטקסט שלכם, ובין שתיהן מוצגים ההבדלים. העתיקו לתיבה העליונה את מה שאתם רוצים לשמור מהטקסט שלכם, ואז שמרו. ${RESOLVE_BUTTONS}`,
  // The form before a save was tried (a session that failed, say)
  merge: `פתרון התנגשות: בשמירה, השינויים שלכם ימוזגו עם השינויים שבאתר. אם הם נוגעים באותן שורות או בשורות סמוכות, ייפתח מסך שבו בוחרים מה לשמור. ${RESOLVE_BUTTONS}`,
  // A merge that succeeded on the first post, held back (an error box)
  held: `השינויים שלכם והשינויים שבאתר לא נוגעים באותן שורות, ולכן אפשר למזג אותם: בשמירה יישמרו גם שינויי האתר וגם השינויים שלכם. עדיין לא נשמר דבר. ${RESOLVE_BUTTONS}`,
  overwrite: `פתרון התנגשות: לא ידוע על איזו גרסה נעשתה העריכה, ולכן אי אפשר למזג. ההבדלים מראים מה ישתנה: שמירה תחליף את הטקסט שבאתר בטקסט שבטופס. ${RESOLVE_BUTTONS_OVERWRITE}`
};

// The fields of the first post of a resolution (main.js; the system test
// sends the same): the edit's text and summary, the local revision it was
// made on (editRevId; never wpEdittime, which MediaWiki does not move on
// after a conflict), and the one-time code. A merge is a save attempt with
// the user's edit token, so the first answer is the conflict screen, or the
// merge held back (RESOLVE_FIRST_FIELD). An overwrite shows the changes
// (wpDiff, which needs no token). Without a token (none could be had),
// MediaWiki shows the form back (session_fail_preview) and saves nothing.
function resolveFormFields({ text, summary, editRevId, againstCurrent, token, nonce }) {
  const fields = { wpTextbox1: text, wpSummary: summary, editRevId: String(editRevId) };
  if (againstCurrent) {
    Object.assign(fields, { wpDiff: '1', [RESOLVE_FIELD]: RESOLVE_OVERWRITE });
  } else {
    Object.assign(fields, { wpSave: '1', [RESOLVE_FIELD]: '1', [RESOLVE_FIRST_FIELD]: '1' }, token ? { wpEditToken: token } : {});
  }
  // MediaWiki takes a form without its last field for a cut one
  return { ...fields, [RESOLVE_NONCE_FIELD]: nonce, wpUnicodeCheck: UNICODE_CHECK, wpUltimateParam: '1' };
}

// MediaWiki's check that the form came through as Unicode (EditPage::UNICODE_CHECK)
const UNICODE_CHECK = 'ℳ𝒲♥𝓊𝓃𝒾𝒸ℴ𝒹ℯ';

const escapeHtml = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
// Around the lines of the downloaded extensions, which need no update.php
// (see settingsHash)
const DOWNLOADED_BLOCK_START = '## Not in the release archive: downloaded by the app (the owner\'s exception, 8 December 2026)';
const DOWNLOADED_BLOCK_END = '## End of the downloaded extensions';
// Which settings file update.php last ran for, successfully
const SCHEMA_STAMP_FILE = 'HamichlolSettings.schema.json';
// Which settings file the update failed for, and since when the wiki runs
// without it. In the MediaWiki folder, like the stamp: an upgrade of MediaWiki
// that succeeds brings a new tree without it (its own update.php covered the
// settings), and one that fails puts the old tree back with it.
const SCHEMA_FAILURE_FILE = 'HamichlolSettings.failed.json';

const INCLUDE_MARKER = '# Added by Hamichlol Offline: extensions and site settings managed by the app';
const INCLUDE_BLOCK = [
  INCLUDE_MARKER,
  `# (${SETTINGS_FILE}, rewritten by the app). To change one of its settings, set it again`,
  '# below this line. To switch the whole file off, comment out the next line.',
  `require_once "$IP/${SETTINGS_FILE}";`,
  ''
].join('\n');

// Bundled extensions the site uses, enabled locally. All of them are in the
// MediaWiki 1.46.2 release archive; an extension missing from the installed
// tree is skipped, so an older or trimmed MediaWiki still starts.
const EXTENSIONS = [
  // Rendering of pages, templates and modules
  'ParserFunctions', //    {{#if}}, {{#switch}}, {{#expr}}, {{#time}} (with the Hebrew names: #תנאי ...)
  'Scribunto', //          {{#invoke}} and the יחידה: namespace (Lua modules)
  'Cite', //               <ref>, <references>
  'TemplateStyles', //     <templatestyles src=...>
  'TemplateData', //       <templatedata> on template pages (shown as a table, not raw JSON)
  'CategoryTree', //       <categorytree>, {{#categorytree}}
  'ImageMap', //           <imagemap>
  'InputBox', //           <inputbox>
  'Poem', //               <poem>
  'Math', //               <math>, <ce>, <chem>; rendered to MathML in PHP ("native"), no service
  'SyntaxHighlight_GeSHi', // <syntaxhighlight>, <source>; plain <pre> where Pygments cannot run
  'Gadgets', //            the site's gadgets, once MediaWiki:Gadgets-definition is imported
  'PageImages', //         page thumbnails in the search suggestions of the skins
  'MultimediaViewer', //   the site's image viewer, for pages with local images
  // Editing
  'WikiEditor', //         the edit toolbar
  'CodeEditor', //         editing modules, CSS and JSON (needs WikiEditor)
  'VisualEditor' //        visual editing; Parsoid runs inside MediaWiki, no service
];

// Not in the release archive; enabled when the app downloaded it (or the user
// put it there). The edit conflict screen in two columns, on for every user
// rather than as a beta feature.
const DOWNLOADED_EXTENSIONS = ['TwoColConflict'];

// On the site but not enabled here:
//   AbuseFilter, CheckUser, ConfirmEdit, Nuke - protection against other
//     users' abuse; a single-user offline copy has none, and AbuseFilter,
//     CheckUser and Nuke add tables (ConfirmEdit would put captchas on the
//     user's own edits)
//   Echo, Thanks, DiscussionTools - notifications and talk-page tools of a
//     shared wiki; they add tables (DiscussionTools also needs Linter). The
//     user's notifications from the site come from the site itself (sync step 5)
//   Linter - lint tracking for the site's maintainers; adds a table and work
//     on every save
//   ReplaceText - bulk replacement across pages, which would turn imported
//     pages into local edits that conflict with later updates from the site
//   TextExtracts - plain-text extracts for API clients (Popups, apps); nothing
//     in the local wiki reads them
//   PdfHandler - needs Ghostscript and poppler on the computer; images are
//     optional and come as thumbnails

// Namespaces of the site (siteinfo, November 2026). Custom ones, all with subpages.
const EXTRA_NAMESPACES = {
  3000: 'טיוטה',
  3001: 'שיחת_טיוטה',
  4000: 'פורטל',
  4001: 'שיחת_פורטל',
  5000: 'תיקון',
  5001: 'שיחת_תיקון'
};

// Name of namespace 4 on the site. Titles of namespace 4 import by number
// (importDump maps namespaces below 100 by number), but links and
// transclusions in the content, such as [[המכלול:...]], only resolve if the
// local name is the same.
const PROJECT_NAMESPACE = 'המכלול';

// Namespace aliases of the site
const NAMESPACE_ALIASES = {
  'מי': -1,
  'ש': 1,
  'U': 2,
  'מש': 2,
  'משתמשת': 2,
  'שיחת_משתמשת': 3,
  'שמש': 3,
  'ויקיפדיה': 4,
  'מכ': 4,
  'שיחת_ויקיפדיה': 5,
  'שמכ': 5,
  'Image': 6,
  'קו': 6,
  'תמונה': 6,
  'Image_talk': 7,
  'שיחת_תמונה': 7,
  'שקו': 7,
  'מו': 8,
  'שמו': 9,
  'תב': 10,
  'שתב': 11,
  'עז': 12,
  'שעז': 13,
  'קט': 14,
  'שקט': 15,
  'י': 828,
  'שי': 829,
  'טי': 3000,
  'שטי': 3001,
  'פ': 4000,
  'שפ': 4001
};

// Programs inside the release that the extensions run. A zip archive keeps
// their executable bit, but extracting it with adm-zip does not, so MediaWiki
// downloaded by the app (on Linux and macOS) has them without it.
const BUNDLED_PROGRAMS = [
  'extensions/Scribunto/includes/Engines/LuaStandalone/binaries/lua5_1_5_linux_64_generic/lua',
  'extensions/Scribunto/includes/Engines/LuaStandalone/binaries/lua5_1_5_linux_32_generic/lua',
  'extensions/Scribunto/includes/Engines/LuaStandalone/binaries/lua5_1_5_mac_lion_fat_generic/lua',
  'extensions/SyntaxHighlight_GeSHi/pygments/pygmentize'
];

function phpString(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function phpArrayLines(entries, indent = '\t') {
  return entries.map(([key, value]) => `${indent}${typeof key === 'number' ? key : phpString(key)} => ${value},`);
}

// Extensions of EXTENSIONS that are present in `mediaWikiDir`.
function availableExtensions(mediaWikiDir) {
  return [...EXTENSIONS, ...DOWNLOADED_EXTENSIONS].filter(name => fs.existsSync(path.join(mediaWikiDir, 'extensions', name, 'extension.json')));
}

// The hooks of a conflict resolved in the local edit page (main.js), active
// only on requests that carry RESOLVE_FIELD. Checked against MediaWiki 1.46.2
// and TwoColConflict REL1_46.
function resolveHooks() {
  const field = phpString(RESOLVE_FIELD);
  const nonce = phpString(RESOLVE_NONCE_FIELD);
  const request = '\\MediaWiki\\Context\\RequestContext::getMain()->getRequest()';
  const notice = name => phpString(escapeHtml(RESOLVE_TEXTS[name]));
  return [
    '## Resolving a conflict: the app posts the edit form with the field hamichlolResolve.',
    '## No VisualEditor there: its switch would take the text box into an editor that saves',
    '## over the current revision, without the three-way merge the form makes.',
    "$wgHooks['VisualEditorBeforeEditor'][] = static function () {",
    `\treturn !${request}->getCheck( ${field} );`,
    '};',
    '# The kind of resolution and the app\'s one-time code go on in the form, through the',
    '# conflict screen to the save (the field of the first post does not)',
    "$wgHooks['EditPage::showEditForm:fields'][] = static function ( $editPage, $output ) {",
    `\t$mode = $output->getRequest()->getVal( ${field} );`,
    '\tif ( $mode === null ) {',
    '\t\treturn;',
    '\t}',
    `\t$output->addHTML( \\MediaWiki\\Html\\Html::hidden( ${field}, $mode === ${phpString(RESOLVE_OVERWRITE)} ? ${phpString(RESOLVE_OVERWRITE)} : '1' ) );`,
    `\t$code = (string)$output->getRequest()->getVal( ${nonce}, '' );`,
    "\tif ( preg_match( '/^[0-9a-f]{32}$/D', $code ) ) {",
    `\t\t$output->addHTML( \\MediaWiki\\Html\\Html::hidden( ${nonce}, $code ) );`,
    '\t}',
    '};',
    '# The first post is a save attempt. It runs only after a merge succeeded (no conflict),',
    '# and holds it back with a message: nothing is saved before the user saw it. The next',
    '# save, without the field, merges and saves.',
    "$wgHooks['EditFilterMergedContent'][] = static function ( $context, $content, $status, $summary, $user, $minorEdit ) {",
    `\tif ( !$context->getRequest()->getCheck( ${phpString(RESOLVE_FIRST_FIELD)} ) || !$context->getRequest()->getCheck( ${field} ) ) {`,
    '\t\treturn true;',
    '\t}',
    "\t$GLOBALS['hamichlolResolveHeld'] = true;",
    `\t$status->fatal( new \\MediaWiki\\Language\\RawMessage( ${phpString(RESOLVE_TEXTS.held)} ) );`,
    '\treturn false;',
    '};',
    '# What the screen shows and what saving does, at its top (not with the message above)',
    "$wgHooks['EditPage::showEditForm:initial'][] = static function ( $editPage, $output ) {",
    `\t$mode = $output->getRequest()->getVal( ${field} );`,
    "\tif ( $mode === null || !empty( $GLOBALS['hamichlolResolveHeld'] ) ) {",
    '\t\treturn;',
    '\t}',
    '\tif ( $editPage->isConflict ) {',
    "\t\t$twoColumns = \\MediaWiki\\Registration\\ExtensionRegistry::getInstance()->isLoaded( 'TwoColConflict' )",
    "\t\t\t&& \\MediaWiki\\MediaWikiServices::getInstance()->getService( 'TwoColConflictContext' )",
    '\t\t\t\t->shouldTwoColConflictBeShown( $editPage->getContext()->getUser(), $editPage->getTitle() );',
    `\t\t$text = $twoColumns ? ${notice('twoColumns')} : ${notice('core')};`,
    '\t} else {',
    `\t\t$text = $mode === ${phpString(RESOLVE_OVERWRITE)} ? ${notice('overwrite')} : ${notice('merge')};`,
    '\t}',
    "\t$editPage->editFormPageTop .= \\MediaWiki\\Html\\Html::noticeBox( $text, 'hamichlol-resolve-notice' );",
    '};',
    '# A second button next to "save": saves the same, and the app then uploads the edit',
    "$wgHooks['EditPageBeforeEditButtons'][] = static function ( $editPage, &$buttons, &$tabindex ) {",
    `\tif ( !$editPage->getContext()->getRequest()->getCheck( ${field} ) || !isset( $buttons['save'] ) ) {`,
    '\t\treturn;',
    '\t}',
    '\t$upload = new \\OOUI\\ButtonInputWidget( [',
    `\t\t'name' => ${phpString(RESOLVE_UPLOAD_BUTTON)},`,
    `\t\t'id' => ${phpString(`${RESOLVE_UPLOAD_BUTTON}Widget`)},`,
    `\t\t'inputId' => ${phpString(RESOLVE_UPLOAD_BUTTON)},`,
    "\t\t'useInputTag' => true,",
    "\t\t'type' => 'submit',",
    "\t\t'flags' => [ 'progressive' ],",
    `\t\t'label' => ${phpString(RESOLVE_UPLOAD_LABEL)},`,
    "\t\t'tabIndex' => ++$tabindex,",
    '\t] );',
    '\t$ordered = [];',
    '\tforeach ( $buttons as $key => $button ) {',
    '\t\t$ordered[$key] = $button;',
    "\t\tif ( $key === 'save' ) {",
    `\t\t\t$ordered[${phpString(RESOLVE_UPLOAD_BUTTON)}] = $upload;`,
    '\t\t}',
    '\t}',
    '\t$buttons = $ordered;',
    '};',
    '# Saved with that button: the address MediaWiki goes to after the save carries the',
    '# one-time code (only after a successful save of an existing page, AS_SUCCESS_UPDATE)',
    "$wgHooks['ArticleUpdateBeforeRedirect'][] = static function ( $article, &$sectionanchor, &$extraq ) {",
    `\t$request = ${request};`,
    `\t$code = (string)$request->getVal( ${nonce}, '' );`,
    `\tif ( $request->wasPosted() && $request->getCheck( ${field} ) && $request->getCheck( ${phpString(RESOLVE_UPLOAD_BUTTON)} )`,
    "\t\t&& preg_match( '/^[0-9a-f]{32}$/D', $code )",
    '\t) {',
    `\t\t$extraq .= ( $extraq === '' ? '' : '&' ) . ${phpString(`${RESOLVE_UPLOADED_PARAM}=`)} . $code;`,
    '\t}',
    '};'
  ];
}

// Content of HamichlolSettings.php for the MediaWiki tree in `mediaWikiDir`.
function buildSettings(mediaWikiDir) {
  const extensions = availableExtensions(mediaWikiDir);
  // CodeEditor cannot be loaded without WikiEditor
  const loaded = extensions.filter(name => name !== 'CodeEditor' || extensions.includes('WikiEditor'));
  const lines = [
    '<?php',
    '# Hamichlol Offline: extensions and site settings, managed by the app.',
    '# This file is rewritten by the app; changes made here are lost. To change a',
    '# setting, set it again in LocalSettings.php after the line that includes this file.',
    '',
    "if ( !defined( 'MEDIAWIKI' ) ) {",
    '\texit;',
    '}',
    '',
    '## Extensions bundled with MediaWiki that the Hamichlol site uses',
    'wfLoadExtensions( [',
    ...loaded.filter(name => EXTENSIONS.includes(name)).map(name => `\t${phpString(name)},`),
    '] );',
    '',
    ...(extensions.includes('TwoColConflict') ? [
      DOWNLOADED_BLOCK_START,
      '# The edit conflict screen in two columns, for every user (not a beta feature)',
      "wfLoadExtension( 'TwoColConflict' );",
      '$wgTwoColConflictBetaFeature = false;',
      DOWNLOADED_BLOCK_END,
      ''
    ] : []),
    '## Namespaces as on the site, so imported titles land in the same namespace',
    '# The name of namespace 4 install.php derived from the site name stays an alias,',
    "# so links to the wiki's own project pages keep working",
    '$hamichlolOldProjectNamespace = $wgMetaNamespace ?: str_replace( \' \', \'_\', $wgSitename );',
    `if ( $hamichlolOldProjectNamespace !== ${phpString(PROJECT_NAMESPACE)} ) {`,
    '\t$wgNamespaceAliases[$hamichlolOldProjectNamespace] = NS_PROJECT;',
    "\t$wgNamespaceAliases['שיחת_' . $hamichlolOldProjectNamespace] = NS_PROJECT_TALK;",
    '}',
    'unset( $hamichlolOldProjectNamespace );',
    `$wgMetaNamespace = ${phpString(PROJECT_NAMESPACE)};`,
    ...Object.entries(EXTRA_NAMESPACES).map(([id, name]) => `$wgExtraNamespaces[${id}] = ${phpString(name)};`),
    ...Object.keys(EXTRA_NAMESPACES).map(id => `$wgNamespacesWithSubpages[${id}] = true;`),
    '$wgNamespaceAliases = [',
    ...phpArrayLines(Object.entries(NAMESPACE_ALIASES).map(([alias, id]) => [alias, id])),
    '] + $wgNamespaceAliases;',
    '',
    '## Settings of the site that change how a page parses or looks',
    "$wgLocaltimezone = 'Asia/Jerusalem';",
    "$wgCategoryCollation = 'uppercase';",
    "$wgExternalLinkTarget = '_blank';",
    '# The site allows pages of up to 30,000 KiB; with the default (2,048 KiB) the import',
    '# of a longer page fails',
    '$wgMaxArticleSize = 30000;',
    '$wgThumbLimits = [ 120, 150, 180, 200, 220, 250, 300, 400 ];',
    '$wgCiteResponsiveReferences = true;',
    '# Off on the site too: {{#len:}} and the other string functions stay unparsed there',
    '$wgPFEnableStringFunctions = false;',
    '',
    ...resolveHooks(),
    '',
    '## Offline: nothing may wait for a service on the network',
    '$wgUseInstantCommons = false;',
    '$wgPingback = false;',
    '# Math renders to MathML in PHP; the other modes need a service or MathJax',
    "$wgDefaultUserOptions['math'] = 'native';",
    '',
    '## Scribunto: the Lua interpreter bundled with the extension (Windows x86/x64,',
    '## Linux x86/x64, macOS x86_64), unless PHP has the luasandbox extension.',
    '## The limits are higher than on the site, which runs the faster LuaSandbox;',
    '## a slow page is better than a script error the site does not show.',
    "$wgScribuntoDefaultEngine = 'luaautodetect';",
    "$wgScribuntoEngineConf['luastandalone']['cpuLimit'] = 30;",
    "$wgScribuntoEngineConf['luastandalone']['memoryLimit'] = 100 * 1024 * 1024;",
    "$wgScribuntoEngineConf['luasandbox']['cpuLimit'] = 30;",
    "$wgScribuntoEngineConf['luasandbox']['memoryLimit'] = 100 * 1024 * 1024;",
    ''
  ];
  return lines.join('\n');
}

// Whether the settings file in `mediaWikiDir`, as it is now, loads one of
// DOWNLOADED_EXTENSIONS (for TwoColConflict: which conflict screen the wiki shows)
function loadsDownloadedExtension(mediaWikiDir, name) {
  const source = readIfExists(path.join(mediaWikiDir, SETTINGS_FILE));
  return Boolean(source) && DOWNLOADED_EXTENSIONS.includes(name) && source.includes(`wfLoadExtension( ${phpString(name)} );`);
}

// Fingerprint of a settings file's content, for SCHEMA_STAMP_FILE: of what
// may need update.php. The block of the downloaded extensions is left out:
// TwoColConflict has no tables, and an optional download must never cost a
// copy of the database and update.php at the next start, nor block
// synchronisation when that update fails. The file is still rewritten with it.
function settingsHash(content) {
  const start = content.indexOf(DOWNLOADED_BLOCK_START);
  const end = content.indexOf(DOWNLOADED_BLOCK_END);
  const schemaPart = start !== -1 && end > start ? content.slice(0, start) + content.slice(end + `${DOWNLOADED_BLOCK_END}\n\n`.length) : content;
  return crypto.createHash('sha256').update(schemaPart).digest('hex');
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// LocalSettings.php source with the include line added at the end, unless
// the settings file is already mentioned anywhere (included, or switched off
// by the user).
function addInclude(localSettingsSource) {
  if (localSettingsSource.includes(SETTINGS_FILE)) {
    return localSettingsSource;
  }
  return `${localSettingsSource.replace(/\s*$/, '')}\n\n${INCLUDE_BLOCK}`;
}

// LocalSettings.php source without the include block addInclude() added, or
// null when the block is there but not as the app wrote it (the user changed
// it): the app then does not guess what to take out.
function removeInclude(localSettingsSource) {
  if (!localSettingsSource.includes(SETTINGS_FILE)) {
    return localSettingsSource;
  }
  const at = localSettingsSource.lastIndexOf(INCLUDE_BLOCK);
  if (at === -1 || localSettingsSource.indexOf(SETTINGS_FILE) < at ||
      localSettingsSource.slice(at + INCLUDE_BLOCK.length).includes(SETTINGS_FILE)) {
    return null;
  }
  const before = localSettingsSource.slice(0, at).replace(/\s*$/, '\n');
  return before + localSettingsSource.slice(at + INCLUDE_BLOCK.length);
}

// Restore the executable bit of the programs the extensions run (Unix only).
function makeProgramsExecutable(mediaWikiDir) {
  if (process.platform === 'win32') {
    return;
  }
  for (const relative of BUNDLED_PROGRAMS) {
    const file = path.join(mediaWikiDir, relative);
    let stats;
    try {
      stats = fs.statSync(file);
    } catch (error) {
      continue;
    }
    if (stats.isFile() && (stats.mode & 0o111) !== 0o111) {
      fs.chmodSync(file, (stats.mode & 0o777) | 0o755);
    }
  }
}

// Scribunto starts its standalone Lua interpreter through proc_open(), and on
// Windows wraps the command in an extra pair of double quotes, a workaround for
// old PHP releases. PHP 8 already runs it as cmd.exe /s /c "<command>", so with
// the extra quotes cmd.exe cannot find the program and every module fails with
// "The interpreter exited with status 1". The statement is unchanged in
// Scribunto's master branch (November 2026); a report on mediawiki.org:
// https://www.mediawiki.org/wiki/Topic:W6pj4xql1tjpvfyb
const LUA_INTERPRETER_FILE = 'extensions/Scribunto/includes/Engines/LuaStandalone/LuaStandaloneInterpreter.php';
const LUA_EXTRA_QUOTES = `$cmd = '"' . $cmd . '"';`;
const LUA_QUOTES_MARKER = '// hamichlol-offline: PHP 8 quotes the command for cmd.exe itself';

// Remove that statement from the MediaWiki tree in `mediaWikiDir` (Windows
// only). Only the exact statement is touched, and only when it occurs once;
// anything else is left as it is and logged, so a Scribunto that changed is
// never edited blindly. A file that cannot be written is logged, never thrown:
// the wiki then starts with modules failing, rather than not at all. Returns
// 'fixed', 'already-fixed', 'not-needed' (not Windows), 'no-scribunto',
// 'unrecognised' or 'failed'.
function fixWindowsLuaLaunch(mediaWikiDir, platform = process.platform) {
  if (platform !== 'win32') {
    return 'not-needed';
  }
  const file = path.join(mediaWikiDir, LUA_INTERPRETER_FILE);
  const source = readIfExists(file);
  if (source === null) {
    return 'no-scribunto';
  }
  if (source.includes(LUA_QUOTES_MARKER)) {
    return 'already-fixed';
  }
  if (source.split(LUA_EXTRA_QUOTES).length !== 2) {
    console.warn(`Scribunto's Lua launch code is not as expected; leaving ${LUA_INTERPRETER_FILE} as it is`);
    return 'unrecognised';
  }
  try {
    replaceFile(file, source.replace(LUA_EXTRA_QUOTES, () => LUA_QUOTES_MARKER));
  } catch (error) {
    // E.g. a file an antivirus keeps locked: modules fail, but the wiki still starts
    console.error(`Could not fix how Scribunto starts Lua (${LUA_INTERPRETER_FILE}): ${error.message}`);
    return 'failed';
  }
  return 'fixed';
}

// Get the programs the extensions run ready to run on this computer
function prepareBundledPrograms(mediaWikiDir) {
  makeProgramsExecutable(mediaWikiDir);
  fixWindowsLuaLaunch(mediaWikiDir);
}

// Written aside and renamed, so PHP never reads half a file
function replaceFile(file, content) {
  fs.writeFileSync(`${file}.tmp`, content);
  fs.renameSync(`${file}.tmp`, file);
}

// Make MediaWiki throw away its cached pages (the parser cache and the file
// cache), as it does when LocalSettings.php changes
// ($wgInvalidateCacheOnLocalSettingsChange): the file's time is moved. Used
// after new settings, and after pages were imported without link updates,
// which leave the cached pages that use a changed template as they were.
function invalidateCachedPages(mediaWikiDir) {
  try {
    const now = new Date();
    fs.utimesSync(path.join(mediaWikiDir, 'LocalSettings.php'), now, now);
  } catch (error) {
    console.error(`Could not mark LocalSettings.php as changed: ${error.message}`);
  }
}

// What writeSettings() would write, without writing anything:
// { hash, schemaUpToDate }, as writeSettings() returns it.
function planSettings(mediaWikiDir) {
  const hash = settingsHash(buildSettings(mediaWikiDir));
  return { hash, schemaUpToDate: readSchemaStamp(mediaWikiDir) === hash };
}

// Write the app's settings into the MediaWiki tree in `mediaWikiDir`, whose
// LocalSettings.php must exist. Returns { hash, schemaUpToDate }: whether
// update.php has already run for exactly this content.
function writeSettings(mediaWikiDir) {
  const settingsFile = path.join(mediaWikiDir, SETTINGS_FILE);
  const localSettings = path.join(mediaWikiDir, 'LocalSettings.php');
  const content = buildSettings(mediaWikiDir);
  const changed = readIfExists(settingsFile) !== content;
  if (changed) {
    replaceFile(settingsFile, content);
  }
  const source = fs.readFileSync(localSettings, 'utf8');
  const patched = addInclude(source);
  if (patched !== source) {
    fs.writeFileSync(localSettings, patched);
  } else if (changed) {
    // MediaWiki throws its cached pages away when LocalSettings.php changes,
    // not when a file it includes does
    invalidateCachedPages(mediaWikiDir);
  }
  prepareBundledPrograms(mediaWikiDir);
  const hash = settingsHash(content);
  return { hash, schemaUpToDate: readSchemaStamp(mediaWikiDir) === hash };
}

// The files writeSettings() changes, as the wiki last ran with them, so that
// restoreFiles() can put them back when the schema update for new settings
// fails: { settings, stamp, localSettings }, each the file's content, or null
// for a file that is not there.
//
// Without a schema stamp, update.php never succeeded for any of the app's
// settings, so the wiki never ran with them (until it does, the app does not
// start it on them): what it ran as is the wiki without the settings file and
// without the line that includes it. That is a wiki installed by a version of
// the app that had no settings file, or a fresh installation (whose
// LocalSettings.php gets the line at installation, before the first start).
// If the user changed that line, it is kept as it is, and so is the file.
function previousFiles(mediaWikiDir) {
  const local = fs.readFileSync(path.join(mediaWikiDir, 'LocalSettings.php'), 'utf8');
  const found = {
    settings: readIfExists(path.join(mediaWikiDir, SETTINGS_FILE)),
    stamp: readIfExists(path.join(mediaWikiDir, SCHEMA_STAMP_FILE)),
    localSettings: local
  };
  if (readSchemaStamp(mediaWikiDir) !== null) {
    return found;
  }
  const withoutInclude = removeInclude(local);
  return withoutInclude === null ? found : { ...found, settings: null, localSettings: withoutInclude };
}

// Put back the files previousFiles() described. Can be repeated.
function restoreFiles(mediaWikiDir, previous) {
  const localSettings = path.join(mediaWikiDir, 'LocalSettings.php');
  // LocalSettings.php first: it must never include a settings file that is gone
  // (rewritten in place, as writeSettings() does, so it keeps its permissions;
  // a write cut off by a crash is simply repeated)
  if (typeof previous.localSettings === 'string' && readIfExists(localSettings) !== previous.localSettings) {
    fs.writeFileSync(localSettings, previous.localSettings);
  }
  for (const [name, content] of [[SETTINGS_FILE, previous.settings], [SCHEMA_STAMP_FILE, previous.stamp]]) {
    const file = path.join(mediaWikiDir, name);
    if (typeof content === 'string') {
      if (readIfExists(file) !== content) {
        replaceFile(file, content);
      }
    } else {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.tmp`, { force: true });
    }
  }
}

function readSchemaStamp(mediaWikiDir) {
  try {
    const stamp = JSON.parse(fs.readFileSync(path.join(mediaWikiDir, SCHEMA_STAMP_FILE), 'utf8'));
    return stamp && typeof stamp.settings === 'string' ? stamp.settings : null;
  } catch (error) {
    return null;
  }
}

// Record that update.php ran successfully for the settings with `hash`.
function writeSchemaStamp(mediaWikiDir, hash) {
  fs.writeFileSync(path.join(mediaWikiDir, SCHEMA_STAMP_FILE), JSON.stringify({ settings: hash }, null, 2));
}

// The failed update: { settings, since, failedAt, error }, or null. A damaged
// record still counts as a failure (of no particular content, so the next
// start tries again): sync is never unblocked by damage.
function readSchemaFailure(mediaWikiDir) {
  const file = path.join(mediaWikiDir, SCHEMA_FAILURE_FILE);
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return null;
  }
  try {
    const record = JSON.parse(source);
    if (record && typeof record === 'object' && typeof record.settings === 'string') {
      return record;
    }
  } catch (error) {
    // damaged
  }
  return { settings: null, since: null, failedAt: null, error: null };
}

// Record that the update for the settings with `hash` failed with `error`
// (a message), keeping the time of the first failure while sync stays blocked.
function writeSchemaFailure(mediaWikiDir, hash, error, now = new Date()) {
  const earlier = readSchemaFailure(mediaWikiDir);
  const record = {
    settings: hash,
    since: (earlier && earlier.since) || now.toISOString(),
    failedAt: now.toISOString(),
    error
  };
  replaceFile(path.join(mediaWikiDir, SCHEMA_FAILURE_FILE), JSON.stringify(record, null, 2));
}

function clearSchemaFailure(mediaWikiDir) {
  const file = path.join(mediaWikiDir, SCHEMA_FAILURE_FILE);
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.tmp`, { force: true });
}

module.exports = {
  SETTINGS_FILE,
  SCHEMA_STAMP_FILE,
  SCHEMA_FAILURE_FILE,
  INCLUDE_MARKER,
  EXTENSIONS,
  DOWNLOADED_EXTENSIONS,
  EXTRA_NAMESPACES,
  NAMESPACE_ALIASES,
  PROJECT_NAMESPACE,
  BUNDLED_PROGRAMS,
  availableExtensions,
  buildSettings,
  loadsDownloadedExtension,
  addInclude,
  removeInclude,
  settingsHash,
  RESOLVE_FIELD,
  RESOLVE_OVERWRITE,
  RESOLVE_FIRST_FIELD,
  RESOLVE_NONCE_FIELD,
  RESOLVE_UPLOAD_BUTTON,
  RESOLVE_UPLOADED_PARAM,
  RESOLVE_UPLOAD_LABEL,
  RESOLVE_TEXTS,
  UNICODE_CHECK,
  resolveFormFields,
  makeProgramsExecutable,
  LUA_INTERPRETER_FILE,
  fixWindowsLuaLaunch,
  prepareBundledPrograms,
  planSettings,
  writeSettings,
  invalidateCachedPages,
  previousFiles,
  restoreFiles,
  readSchemaStamp,
  writeSchemaStamp,
  readSchemaFailure,
  writeSchemaFailure,
  clearSchemaFailure
};
