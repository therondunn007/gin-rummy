// Vercel serverless function: mint short-lived Cloudflare TURN
// credentials for voice chat, as a backup relay alongside ExpressTURN.
//
// Server-only environment variables (set in the Vercel dashboard,
// never committed, never sent to the browser):
//   CLOUDFLARE_TURN_KEY_ID     Cloudflare "Turn Token ID"
//   CLOUDFLARE_TURN_API_TOKEN  Cloudflare TURN API token (shown once)
//   FIREBASE_SERVICE_ACCOUNT   already set for push; used here only to
//                              verify the caller's Firebase ID token.
//
// If the Cloudflare variables are not set yet, this returns a clean
// 503 and the client simply uses ExpressTURN alone — voice keeps
// working exactly as before. The browser only ever receives
// short-lived (24h) TURN credentials, never the long-term key.
let app = null;
function getAuth() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return null;
  const admin = require('firebase-admin');
  if (!app) {
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    app = admin.initializeApp({
      credential: admin.credential.cert(sa),
      databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
    });
  }
  return admin.auth(app);
}

// Cloudflare returns { iceServers: { urls:[...], username, credential } }
// (an array shape is also tolerated). Normalize to an array of
// RTCIceServer objects and drop port-53 URLs, which browsers reject.
function normalizeIceServers(payload) {
  let list = payload && payload.iceServers;
  if (!list) return null;
  if (!Array.isArray(list)) list = [list];
  const out = [];
  for (const entry of list) {
    if (!entry) continue;
    let urls = entry.urls || entry.url;
    if (!urls) continue;
    if (!Array.isArray(urls)) urls = [urls];
    urls = urls.filter(u => typeof u === 'string' && !/:53(\?|$)/.test(u));
    if (!urls.length) continue;
    const server = { urls };
    if (entry.username) server.username = entry.username;
    if (entry.credential) server.credential = entry.credential;
    out.push(server);
  }
  return out.length ? out : null;
}

// One cached credential set per warm instance, refreshed at half TTL,
// so a room full of phones cannot mint unlimited credentials.
let cache = { iceServers: null, expiresAt: 0 };
const TTL_SECONDS = 86400;

// Lengths only (never values): lets a screenshot show whether the
// values typed into Vercel were truncated or corrupted in transit.
function envLengths() {
  const keyId = (process.env.CLOUDFLARE_TURN_KEY_ID || '').trim();
  const apiToken = (process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  return ':keyIdLen=' + keyId.length + ':tokenLen=' + apiToken.length;
}

async function mintCredentials() {
  const now = Date.now();
  if (cache.iceServers && now < cache.expiresAt) return cache.iceServers;
  const keyId = (process.env.CLOUDFLARE_TURN_KEY_ID || '').trim();
  const apiToken = (process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  const resp = await fetch(
    'https://rtc.live.cloudflare.com/v1/turn/keys/' +
      encodeURIComponent(keyId) + '/credentials/generate-ice-servers',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
    }
  );
  if (!resp.ok) {
    throw new Error('cloudflare_turn_http_' + resp.status + envLengths());
  }
  const iceServers = normalizeIceServers(await resp.json());
  if (!iceServers) throw new Error('cloudflare_turn_bad_shape' + envLengths());
  cache = { iceServers, expiresAt: now + (TTL_SECONDS * 1000) / 2 };
  return iceServers;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }
  if (!process.env.CLOUDFLARE_TURN_KEY_ID || !process.env.CLOUDFLARE_TURN_API_TOKEN) {
    return res.status(503).json({ ok: false, error: 'backup_relay_not_configured' });
  }
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!idToken) {
    return res.status(401).json({ ok: false, error: 'missing_id_token' });
  }
  let auth;
  try {
    auth = getAuth();
  } catch (e) {
    auth = null;
  }
  if (!auth) {
    return res.status(503).json({ ok: false, error: 'auth_not_configured' });
  }
  try {
    await auth.verifyIdToken(idToken);
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'bad_id_token' });
  }
  try {
    const iceServers = await mintCredentials();
    return res.status(200).json({ ok: true, iceServers });
  } catch (e) {
    let detail = (e && e.message ? String(e.message) : 'unknown');
    if (detail.indexOf('keyIdLen=') === -1) detail += envLengths();
    console.error('turn-credentials: ' + detail);
    return res.status(502).json({ ok: false, error: 'backup_relay_unavailable', detail: detail.slice(0, 160) });
  }
};

module.exports._internals = { normalizeIceServers };
