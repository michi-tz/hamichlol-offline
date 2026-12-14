// The Hamichlol site, which the app synchronises with.
//
// HAMICHLOL_SITE_URL points the app at another site with the same layout (the
// tests' fake site, or a test wiki); in dev mode the app reaches no site
// unless it is set.

const DEFAULT_SITE_URL = 'https://www.hamichlol.org.il';
// The hosts the site's pages are served from (the export's <base> names one)
const SITE_HOSTS = ['www.hamichlol.org.il', 'hamichlol.org.il'];
// The site's API (confirmed by the owner on 1 December 2026); rest.php sits
// next to it, as MediaWiki installs them
const SCRIPT_PATH = '/w';

// The app's OAuth 2.0 client ("consumer") on the site, registered at
// Special:OAuthConsumerRegistration by the owner on 1 December 2026 (see
// docs/sync-sketch.md). Public: it is in the address of every login, and the
// client is not confidential (the "secret" the site showed is not used).
// HAMICHLOL_OAUTH_CLIENT_ID overrides it; set to an empty value, the app acts
// as if no client were registered.
const OAUTH_CLIENT_ID = 'ba8bdbe9f6854a76f1c692ede1b52efe';

function siteUrl() {
  return (process.env.HAMICHLOL_SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
}

const apiUrl = () => `${siteUrl()}${SCRIPT_PATH}/api.php`;
const restUrl = path => `${siteUrl()}${SCRIPT_PATH}/rest.php${path}`;

// The address of the page `title` on the site
const pageUrl = title => `${siteUrl()}${SCRIPT_PATH}/index.php?${new URLSearchParams({ title })}`;

function oauthClientId() {
  const override = process.env.HAMICHLOL_OAUTH_CLIENT_ID;
  return override !== undefined ? override : OAUTH_CLIENT_ID;
}

// Whether `url` is a page of the site: https on its hosts, or the site the
// app was pointed at
function isSiteUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return false;
  }
  if (process.env.HAMICHLOL_SITE_URL) {
    return parsed.origin === new URL(siteUrl()).origin;
  }
  return parsed.protocol === 'https:' && SITE_HOSTS.includes(parsed.hostname);
}

module.exports = {
  // Kept for code that names the site itself, not its address
  SITE_URL: DEFAULT_SITE_URL,
  SITE_HOSTS,
  siteUrl,
  apiUrl,
  restUrl,
  pageUrl,
  oauthClientId,
  isSiteUrl
};
