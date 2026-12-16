// Vercel serverless function: send a "your turn" nudge push notification
// to one seated player at a Gin Rummy table, when another seated player taps
// Nudge. Called by the nudging player's client after the 30-second idle
// window. The Firebase service account JSON lives in the
// FIREBASE_SERVICE_ACCOUNT environment variable (set in the Vercel
// dashboard). It is never committed to the repo, and the key value never
// appears in logs or responses. The dedicated push service account needs
// BOTH an FCM send role (roles/firebasecloudmessaging.admin) and RTDB
// read/write (roles/firebasedatabase.admin).
//
// One nudge per turn per nudger, enforced server-side in
// ginRummyRooms/{code}/nudges/{turnKey}/{fromUid} (written by firebase-admin, which
// bypasses the RTDB rules, so no rules change is needed). Entries are tiny
// and die with the room when the daily sweep deletes it. The guard is only
// written after a push actually lands, so a no-token / failed send does
// not burn the one nudge for that turn.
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

function seatOf(roomData, uid) {
  const players = roomData.players || {};
  for (const key of Object.keys(players)) {
    const p = players[key];
    if (p && typeof p === 'object' && p.uid === uid) return key;
    if (typeof p === 'string' && p === uid) return key;
  }
  return null;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const fromUid = body.fromUid;
    const toUid = body.toUid;
    if (!room || !fromUid || !toUid) {
      return res.status(400).json({ error: 'room, fromUid and toUid required' });
    }
    if (fromUid === toUid) return res.status(403).json({ error: 'cannot nudge yourself' });

    const db = getApp().database();
    const roomSnap = await db.ref('ginRummyRooms/' + room).get();
    if (!roomSnap.exists()) return res.status(404).json({ error: 'no such room' });
    const roomData = roomSnap.val();

    // Both players must actually be seated at this table, or nobody can
    // spam notifications at strangers by guessing room codes.
    const uids = seatedUids(roomData);
    if (!uids.includes(fromUid)) return res.status(403).json({ error: 'nudger is not seated at this table' });
    if (!uids.includes(toUid)) return res.status(403).json({ error: 'nudged player is not seated at this table' });

    // Only nudge when it is actually the target's turn right now.
    const pub = roomData.public || {};
    const currentSeat = pub.current;
    const toSeat = seatOf(roomData, toUid);
    if (currentSeat === undefined || currentSeat === null || String(currentSeat) !== String(toSeat)) {
      return res.status(200).json({ sent: 0, reason: 'not-their-turn' });
    }
    const turnKey = [pub.handNo ?? 0, pub.trickNo ?? 0, currentSeat].join('_');

    // One nudge per turn per nudger (checked now, written after a send).
    const guardRef = db.ref('ginRummyRooms/' + room + '/nudges/' + turnKey + '/' + fromUid);
    const guardSnap = await guardRef.get();
    if (guardSnap.exists()) {
      const prev = guardSnap.val();
      const prevTs = (prev && typeof prev === 'object' && prev.ts) || prev || 0;
      if (Date.now() - Number(prevTs) < 120000) {
        return res.status(200).json({ sent: 0, reason: 'already-nudged' });
      }
    }

    const code = (roomData.meta && roomData.meta.code) || room;
    const url = 'https://gin-rummy-nu.vercel.app?room=' + code;

    const byToken = await collectTokens(db, [toUid]);
    if (!byToken.size) return res.status(200).json({ sent: 0, failed: 0, reason: 'no tokens' });

    const out = await sendAndPrune(db, byToken, {
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: 'Your turn at the table', body: 'Tap to play your card.', room: code, url, type: 'nudge', tag: 'gin-rummy-nudge' },
    }, 'nudge');
    if (out.sent > 0) await guardRef.set({ ts: Date.now() }).catch(() => {});
    return res.status(200).json(out);
  } catch (e) {
    console.error('nudge error', errText(e));
    return res.status(500).json({ error: 'nudge failed: ' + errText(e) });
  }
};
