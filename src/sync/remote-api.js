// Requests to the Hamichlol site: its action API (api.php) and its REST API
// (rest.php, where the OAuth extension lives).
//
// What can go wrong is told apart, because the callers act differently on it:
//   SiteUnreachableError  no connection, a timeout, a server error, or a page
//                         that is not the site's answer (Cloudflare's challenge,
//                         which the site shows outside Israel). Nothing is wrong
//                         with the account: try again later.
//   AuthError             the site refused the account's token
//   ApiError              the site answered with an error of its own
//
// Codes and tokens never reach a log or an error message.

const site = require('./site');

const REQUEST_TIMEOUT_MS = 30000;

// No personal detail: the app's name and version only
let userAgent = 'HamichlolOffline (desktop app)';
let fetchImpl = (...args) => fetch(...args);

class SiteUnreachableError extends Error {
  constructor(reason) {
    super(`אין גישה לאתר המכלול: ${reason}`);
    this.reason = reason;
  }
}

class AuthError extends Error {}

class ApiError extends Error {
  // `status`: the HTTP status of the answer, where there was one
  constructor(code, info, status = null) {
    super(`האתר החזיר שגיאה: ${info || code}`);
    this.code = code;
    this.status = status;
  }
}

function setFetch(implementation) {
  fetchImpl = implementation;
}

function setUserAgent(value) {
  userAgent = value;
}

// The site's own answers are JSON; a challenge or error page of a proxy in
// front of it is HTML
function isJson(response) {
  return /\bjson\b/i.test(response.headers.get('content-type') || '');
}

// fetch() with a timeout, whose failures are SiteUnreachableError
async function request(url, options = {}) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SiteUnreachableError('תם הזמן להמתנה לתשובה'));
    }, REQUEST_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([
      fetchImpl(url, { ...options, signal: controller.signal, headers: { 'User-Agent': userAgent, ...(options.headers || {}) } }),
      timeout
    ]);
    const body = await Promise.race([response.text(), timeout]);
    return { status: response.status, json: isJson(response) ? parseJson(body) : null, headers: response.headers };
  } catch (error) {
    if (error instanceof SiteUnreachableError) {
      throw error;
    }
    // What went wrong, without the address (it can hold a code or a token)
    const cause = error.cause && (error.cause.code || error.cause.message);
    console.error(`A request to the site failed: ${error.name}: ${String(error.message).replace(/\S*:\/\/\S*/g, '<url>')}${cause ? ` (${String(cause).replace(/\S*:\/\/\S*/g, '<url>')})` : ''}`);
    throw new SiteUnreachableError('אין חיבור לאינטרנט, או שהאתר אינו עונה');
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

// An answer that is not the site's own: blocked, a server error, a redirect
function notTheSite(response) {
  if (response.json !== null) {
    return null;
  }
  if (response.status === 403 || response.status === 429 || response.status === 503) {
    return new SiteUnreachableError(`הבקשה נחסמה (קוד ${response.status}). האתר חוסם גישה אוטומטית מחוץ לישראל`);
  }
  return new SiteUnreachableError(`תשובה לא צפויה מהאתר (קוד ${response.status})`);
}

// The parameters every call of the action API carries
function apiParams(params) {
  return { format: 'json', formatversion: '2', errorformat: 'plaintext', uselang: 'he', ...params };
}

// The answer of the action API, or the error it stands for
function apiAnswer(response) {
  const unreachable = notTheSite(response);
  if (unreachable) {
    throw unreachable;
  }
  const errors = response.json.errors || (response.json.error ? [response.json.error] : []);
  if (errors.length > 0) {
    const { code, text, info } = errors[0];
    // The OAuth extension's codes for a token it does not accept
    // (SessionProvider: mwoauth-invalid-authorization and its variants)
    if (response.status === 401 || /^mwoauth-invalid-authorization/.test(code || '')) {
      throw new AuthError(text || info || code);
    }
    throw new ApiError(code, text || info, response.status);
  }
  if (response.status === 401) {
    throw new AuthError('האתר לא קיבל את פרטי ההתחברות');
  }
  if (response.status >= 500) {
    // A server error, in JSON but without the API's error
    throw new ApiError(`http-${response.status}`, `שגיאת שרת (קוד ${response.status})`, response.status);
  }
  return response.json;
}

// Call the action API with `params` (GET), as the holder of `accessToken`
// (OAuth 2.0), and return its answer
async function apiGet(params, { accessToken } = {}) {
  const response = await request(`${site.apiUrl()}?${new URLSearchParams(apiParams(params))}`, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {}
  });
  return apiAnswer(response);
}

// Call the action API with `params` as a form (POST), as the holder of
// `accessToken`: for what writes to the site (an edit), whose text can be
// longer than an address may be. Errors as apiGet's. A request that was cut
// off (SiteUnreachableError) may still have been done by the site.
async function apiPost(params, { accessToken } = {}) {
  const response = await request(site.apiUrl(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
    },
    body: new URLSearchParams(apiParams(params)).toString()
  });
  return apiAnswer(response);
}

// POST a form to the REST API's `path` (the OAuth token endpoint). Returns
// { status, json }; an answer that is not the site's own throws.
async function restPost(path, form) {
  const response = await request(site.restUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString()
  });
  const unreachable = notTheSite(response);
  if (unreachable) {
    throw unreachable;
  }
  return response;
}

// GET the REST API's `path` as the holder of `accessToken`
async function restGet(path, { accessToken } = {}) {
  const response = await request(site.restUrl(path), {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {}
  });
  const unreachable = notTheSite(response);
  if (unreachable) {
    throw unreachable;
  }
  if (response.status === 401) {
    throw new AuthError('האתר לא קיבל את פרטי ההתחברות');
  }
  if (response.status !== 200) {
    throw new ApiError(String(response.status), (response.json && (response.json.messageTranslations?.he || response.json.message)) || `קוד ${response.status}`);
  }
  return response.json;
}

module.exports = { setFetch, setUserAgent, apiGet, apiPost, restPost, restGet, SiteUnreachableError, AuthError, ApiError, REQUEST_TIMEOUT_MS };
