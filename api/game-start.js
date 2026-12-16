// Vercel serverless function: send a "the host started the game" push
// notification to the other players seated at a Gin Rummy table.
// Called by the host's client right after they start the game from the
// lobby (mpHostStart). Mirrors api/notify.js (join notifications) and
// api/queue-notify.js (seat-open notifications).
// The Firebase service account JSON lives in the FIREBASE_SERVICE_ACCOUNT
// environment variable (set in the Vercel dashboard). It is never committed
// to the repo, and the key value never appears in logs or responses.
// The dedicated push service account needs BOTH an FCM send role
// (roles/firebasecloudmessaging.admin) and RTDB read/write
// (roles/firebasedatabase.admin).
const admin = require('firebase-admin');

let app = null;
function getApp() {
  if (app) return app;
  if (admin.apps.length) { app = admin.apps[0]; return app; }
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT not configured');
  }
  let sa;
  try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
  catch (e) { throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON'); }
  if (!sa || !sa.project_id || !sa.client_email || !sa.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT not configured');
  }
  app = admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
  });
  return app;
}

// Error code/message only — never token or key material.
function errText(e) {
  return String((e && (e.code || e.message)) || 'unknown').slice(0, 200);
}

// token -> [{uid, key}] so duplicates send once and dead tokens prune
// every stored copy. Tokens shape: pushTokens/{uid}/{pushKey} = {token, at}
// (a bare string at pushTokens/{uid} is also accepted).
async function collectTokens(db, uids) {
  const byToken = new Map();
  const add = (token, uid, key) => {
    if (typeof token !== 'string' || !token) return;
    if (!byToken.has(token)) byToken.set(token, []);
    byToken.get(token).push({ uid, key });
  };
  for (const uid of uids) {
    const snap = await db.ref('pushTokens/' + uid).get();
    if (!snap.exists()) continue;
    const val = snap.val();
    if (typeof val === 'string') add(val, uid, null);
    else if (val && typeof val === 'object') {
      for (const k of Object.keys(val)) {
        const t = val[k];
        if (typeof t === 'string') add(t, uid, k);
        else if (t && typeof t.token === 'string') add(t.token, uid, k);
      }
    }
  }
  return byToken;
}

// Send (chunked at FCM's 500-token multicast limit), prune tokens FCM
// says are dead, and surface the first error code instead of failing
// silently — a dedicated push service account missing the FCM or RTDB
// role shows up here / in the Vercel logs by code, not as a bare count.
async function sendAndPrune(db, byToken, message, label) {
  const tokens = [...byToken.keys()];
  let sent = 0, failed = 0, pruned = 0, firstErr = null;
  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    const result = await admin.messaging().sendEachForMulticast({ ...message, tokens: chunk });
    sent += result.successCount;
    failed += result.failureCount;
    const dead = [];
    (result.responses || []).forEach((r, j) => {
      const code = r.error && r.error.code;
      if (!code) return;
      if (!firstErr) firstErr = code;
      if (code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token') {
        for (const entry of byToken.get(chunk[j]) || []) dead.push(entry);
      }
    });
    for (const entry of dead) {
      await db.ref('pushTokens/' + entry.uid + (entry.key ? '/' + entry.key : ''))
        .remove().then(() => { pruned++; }).catch(() => {});
    }
  }
  if (failed) console.error(label + ' push failures', { sent, failed, pruned, reason: firstErr });
  return { sent, failed, pruned, ...(firstErr ? { reason: firstErr } : {}) };
}

// players node shape: ginRummyRooms/{code}/players/{seat} = {uid, name, ...}
// Be tolerant: also accept a uid-keyed map.
function seatedUids(roomData) {
  const players = roomData.players || {};
  const uids = [];
  for (const key of Object.keys(players)) {
    const p = players[key];
    if (p && typeof p === 'object' && typeof p.uid === 'string') uids.push(p.uid);
    else if (p && typeof p === 'object' && typeof p.name === 'string') uids.push(key);
    else if (typeof p === 'string') uids.push(p);
  }
  return uids;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const hostUid = body.hostUid;
    const hostName = body.hostName;
    if (!room || !hostUid) return res.status(400).json({ error: 'room and hostUid required' });

    const db = getApp().database();
    const roomSnap = await db.ref('ginRummyRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(404).json({ error: 'no such room' });
    const roomData = roomSnap.val();

    // Only the room's actual host may trigger this, or nobody can spam
    // notifications at strangers by guessing room codes.
    const host = roomData.meta && roomData.meta.hostUid;
    if (host !== hostUid) return res.status(403).json({ error: 'caller is not the host of this table' });

    const code = (roomData.meta && roomData.meta.code) || room;
    const url = 'https://gin-rummy-nu.vercel.app?room=' + code;
    const name = String(hostName || 'The host').slice(0, 40);

    const byToken = await collectTokens(db, seatedUids(roomData).filter((uid) => uid !== hostUid));
    if (!byToken.size) return res.status(200).json({ sent: 0, failed: 0, reason: 'no tokens for other players' });

    const out = await sendAndPrune(db, byToken, {
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: name + ' started the game', body: 'Tap to jump in.', room: code, url: url, type: 'start', hostName: name, tag: 'gin-rummy-game-start' },
    }, 'game-start');
    return res.status(200).json(out);
  } catch (e) {
    console.error('game-start error', errText(e));
    return res.status(500).json({ error: 'game-start failed: ' + errText(e) });
  }
};
