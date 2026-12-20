// Vercel serverless function: mint short-lived Cloudflare TURN
// credentials for voice chat. This is the ONLY TURN credential path:
// no static TURN username/credential is shipped to the browser.
//
// Server-only environment variables (set in the Vercel dashboard,
// never committed, never sent to the browser):
//   CLOUDFLARE_TURN_KEY_ID     Cloudflare "Turn Token ID"
//   CLOUDFLARE_TURN_API_TOKEN  Cloudflare TURN API token (shown once)
//   FIREBASE_SERVICE_ACCOUNT   already set for push; used here only to
//                              verify the caller's Firebase ID token.
//
// If any of those variables are not set, this returns a clean 503 and
// the client falls back to STUN only (direct connections may still
// work; relayed voice will not). The browser only ever receives
// short-lived (1h) TURN credentials, never the long-term key.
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
// RTCIceServer objects, keep only stun/turn(s) URLs, and drop port-53
// URLs, which browsers reject.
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
    urls = urls.filter(u =>
      typeof u === 'string' &&
      /^(stun|stuns|turn|turns):[^\s]+$/.test(u) &&
      !/:53(\?|$)/.test(u));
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
let cache = { iceServers: null, refreshAt: 0, expiresAt: 0 };
const TTL_SECONDS = 3600;

// Best-effort per-instance rate limit (serverless instances are not
// shared, so this bounds abuse per warm instance, not globally).
// The credential cache above is the main minting bound.
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMITS = { uid: 30, ip: 60 };
const rateBuckets = new Map();
function rateLimited(kind, key, now) {
  if (!key) return false;
  const bucketKey = kind + ':' + key;
  let bucket = rateBuckets.get(bucketKey);
  if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
    bucket = { windowStart: now, count: 0 };
    rateBuckets.set(bucketKey, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets) {
      if (now - v.windowStart >= RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return bucket.count > RATE_LIMITS[kind];
}
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || '';
}

async function mintCredentials() {
  const now = Date.now();
  if (cache.iceServers && now < cache.refreshAt) return cache;
  const keyId = (process.env.CLOUDFLARE_TURN_KEY_ID || '').trim();
  const apiToken = (process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let resp;
  try {
    resp = await fetch(
      'https://rtc.live.cloudflare.com/v1/turn/keys/' +
        encodeURIComponent(keyId) + '/credentials/generate-ice-servers',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
        signal: controller.signal,
      }
    );
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    throw new Error('cloudflare_turn_http_' + resp.status);
  }
  const iceServers = normalizeIceServers(await resp.json());
  if (!iceServers) throw new Error('cloudflare_turn_bad_shape');
  const mintedAt = Date.now();
  cache = {
    iceServers,
    refreshAt: mintedAt + (TTL_SECONDS * 1000) / 2,
    expiresAt: mintedAt + TTL_SECONDS * 1000,
  };
  return cache;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Authorization');
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }
  if (!process.env.CLOUDFLARE_TURN_KEY_ID || !process.env.CLOUDFLARE_TURN_API_TOKEN) {
    return res.status(503).json({ ok: false, error: 'relay_not_configured' });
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
  let decoded;
  try {
    decoded = await auth.verifyIdToken(idToken);
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'bad_id_token' });
  }
  const now = Date.now();
  if (rateLimited('uid', decoded && decoded.uid, now) ||
      rateLimited('ip', clientIp(req), now)) {
    res.setHeader('Retry-After', String(RATE_WINDOW_MS / 1000));
    return res.status(429).json({ ok: false, error: 'rate_limited' });
  }
  try {
    const minted = await mintCredentials();
    return res.status(200).json({
      ok: true,
      iceServers: minted.iceServers,
      ttlSeconds: TTL_SECONDS,
      expiresAt: minted.expiresAt,
    });
  } catch (e) {
    // Log the failure class only; never env values or their lengths.
    console.error('turn-credentials: ' + String((e && e.message) || 'unknown').slice(0, 80));
    return res.status(502).json({ ok: false, error: 'relay_unavailable' });
  }
};

module.exports._internals = { normalizeIceServers, rateLimited, TTL_SECONDS };
