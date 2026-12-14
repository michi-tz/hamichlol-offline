// Versions of the bundled servers and where to download them.
//
// To apply security updates, bump the versions here and run `npm run check-downloads`
// to verify that every URL is reachable. PHP and MariaDB are installed into
// versioned folders, so a new version is downloaded next to the old one and the
// database (stored separately) is kept.
//
// Compatibility notes:
// - PHP follows the branch Wikimedia runs in production, so the wiki meets the
//   same PHP behaviour its code is exercised with every day. A PHP that is
//   already installed on the computer is used only if it is of this branch:
//   a PHP newer than the MediaWiki release supports can break every page (as
//   PHP 8.5 did with the previously pinned MediaWiki 1.43).
//   Only the branch is fixed, not the patch release: PHP's security fixes come
//   as patch releases, so the app downloads the newest release of the branch
//   that windows.php.net lists (php.releases), checked against the SHA-256
//   the list gives. PHP_VERSION is the oldest release the app downloads, and
//   what it downloads when the list cannot be read; a release already
//   downloaded keeps running until a newer one replaces it.
// - MediaWiki follows the branch the Hamichlol site runs (1.46 since November
//   2026), so pages, templates and modules behave as they do on the site. 1.46
//   is not an LTS release: when the site moves to a new branch, bump
//   MEDIAWIKI_VERSION too.
//   As for PHP, only the branch is fixed, not the patch release: a new wiki
//   gets the newest release of the branch listed on releases.wikimedia.org
//   (mediawiki.releases), and MEDIAWIKI_VERSION is the oldest release the app
//   downloads, and what it downloads when the list cannot be read. There is no
//   checksum to verify it against (the site publishes only GPG signatures); it
//   comes from Wikimedia's own site over HTTPS.
//   An installed wiki keeps its patch release: the owner decided (December
//   2026) that a wiki is upgraded only to a new branch (MediaWiki's mailing
//   list says patch releases of a branch need no update.php). Security fixes
//   within the branch therefore do not reach an installed wiki. Wikis of an older branch are upgraded in
//   place, on request (server-manager's upgradeMediaWiki, which runs
//   update.php), to the newest release of this branch. A MediaWiki already
//   installed on the computer is used only if it is of this branch.
//   MediaWiki 1.46 requires PHP 8.3.0 or later (includes/PHPVersionCheck.php and
//   composer.json of the 1.46.2 release), which PHP_VERSION meets.
// - MariaDB 11.8 is an LTS release.
// - PHP 8.0-8.3 Windows builds use Visual Studio 2019 (vs16); PHP 8.4+ uses vs17.

const PHP_VERSION = '8.3.37';
const MARIADB_VERSION = '11.8.9';
const MEDIAWIKI_VERSION = '1.46.2';

const PHP_BRANCH = PHP_VERSION.split('.').slice(0, 2).join('.');
const MEDIAWIKI_BRANCH = MEDIAWIKI_VERSION.split('.').slice(0, 2).join('.');
// The thread-safe x64 build, as the "ts-vs16-x64" entry of the release list
const PHP_BUILD = 'ts-vs16-x64';
const phpZipName = version => `php-${version}-Win32-vs16-x64.zip`;
const PHP_ZIP = phpZipName(PHP_VERSION);
const MARIADB_ZIP = `mariadb-${MARIADB_VERSION}-winx64.zip`;

const DOWNLOADS = {
  php: {
    version: PHP_VERSION,
    // The newest release of each branch, with its files and their SHA-256
    releases: 'https://windows.php.net/downloads/releases/releases.json',
    build: PHP_BUILD,
    // windows.php.net moves a release to /archives/ once a newer one is out.
    urls: [
      `https://windows.php.net/downloads/releases/${PHP_ZIP}`,
      `https://windows.php.net/downloads/releases/archives/${PHP_ZIP}`
    ]
  },
  mariadb: {
    version: MARIADB_VERSION,
    urls: [
      `https://archive.mariadb.org/mariadb-${MARIADB_VERSION}/winx64-packages/${MARIADB_ZIP}`,
      `https://downloads.mariadb.com/MariaDB/mariadb-${MARIADB_VERSION}/winx64-packages/${MARIADB_ZIP}`
    ]
  },
  mediawiki: {
    version: MEDIAWIKI_VERSION,
    // The releases of the branch: a directory listing of mediawiki-<version>.zip files
    releases: `https://releases.wikimedia.org/mediawiki/${MEDIAWIKI_BRANCH}/`,
    urls: [
      `https://releases.wikimedia.org/mediawiki/${MEDIAWIKI_BRANCH}/mediawiki-${MEDIAWIKI_VERSION}.zip`
    ]
  }
};

// Extensions that are not in MediaWiki's release archive, downloaded next to
// it. Only TwoColConflict, the owner's exception (8 December 2026) to "only
// extensions in the release archive": its two-column edit conflict screen is
// where a conflict with the site is resolved.
//   The archive is the extension's branch (REL1_46 for MediaWiki 1.46) from
// Wikimedia's Gerrit, the extension's own repository: a .tar.gz made by
// gitiles at an address that follows the branch name, with the files at its
// root. Until 14 December 2026 it came from Wikimedia's mirror on GitHub,
// which the owner's network filter blocked; the owner asked to move to Gerrit,
// and the source was replaced, not joined by a second one. Wikimedia's
// extension distributor (extdist) also has branch archives, but their name
// holds a commit (found through mediawiki.org's API), so two requests. No
// source publishes a checksum; the app checks that extension.json names the
// extension and that its `requires` accepts the wiki's MediaWiki version.
const EXTENSION_DOWNLOADS = {
  TwoColConflict: {
    format: 'tar.gz',
    urls: branch => [
      `https://gerrit.wikimedia.org/r/plugins/gitiles/mediawiki/extensions/TwoColConflict/+archive/refs/heads/${branch}.tar.gz`
    ]
  }
};

// The branch of an extension that goes with MediaWiki `version` ("1.46.2" -> "REL1_46"), or null
function extensionBranch(version) {
  const match = /^(\d+)\.(\d+)\./.exec(version || '');
  return match ? `REL${match[1]}_${match[2]}` : null;
}

module.exports = { DOWNLOADS, EXTENSION_DOWNLOADS, PHP_BRANCH, MEDIAWIKI_BRANCH, phpZipName, extensionBranch };
