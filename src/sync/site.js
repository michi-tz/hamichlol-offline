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
// Special:OAuthConsumerRegistration (see docs/sync-sketch.md). Not secret: the
// client is not confidential. Empty until it is registered;
// HAMICHLOL_OAUTH_CLIENT_ID overrides it.
const OAUTH_CLIENT_ID = '';

function siteUrl() {
  return (process.env.HAMICHLOL_SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
}

const apiUrl = () => `${siteUrl()}${SCRIPT_PATH}/api.php`;
const restUrl = path => `${siteUrl()}${SCRIPT_PATH}/rest.php${path}`;

function oauthClientId() {
  return process.env.HAMICHLOL_OAUTH_CLIENT_ID || OAUTH_CLIENT_ID;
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
  oauthClientId,
  isSiteUrl
};
