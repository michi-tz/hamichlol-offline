// The Hamichlol site, which the app synchronises with
const SITE_URL = 'https://www.hamichlol.org.il';
// The site's API (confirmed by the owner on 1 December 2026)
const API_URL = `${SITE_URL}/w/api.php`;
// The hosts the site's pages are served from (the export's <base> names one)
const SITE_HOSTS = ['www.hamichlol.org.il', 'hamichlol.org.il'];

module.exports = { SITE_URL, API_URL, SITE_HOSTS };
