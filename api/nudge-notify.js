// Vercel serverless function: send a "your turn" nudge push notification
// to one seated player at a Gin Rummy table, when another seated player taps
// Nudge. Called by the nudging player's client after the 30-second idle
// window. The Firebase service account JSON lives in the
// FIREBASE_SERVICE_ACCOUNT environment variable (set in the Vercel
// dashboard). It is never committed to the repo, and the key value never
// appears in logs or responses.
//
// One nudge per turn per nudger, enforced server-side in
// ginRummyRooms/{code}/nudges/{turnKey}/{fromUid} (written by firebase-admin, which
// bypasses the RTDB rules, so no rules change is needed). Entries are tiny
// and die with the room when the daily sweep deletes it.
const admin = require('firebase-admin');

let app = null;
function getApp() {
  if (app) return app;
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
  app = admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
  });
  return app;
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

    // One nudge per turn per nudger.
    const guardRef = db.ref('ginRummyRooms/' + room + '/nudges/' + turnKey + '/' + fromUid);
    const guardSnap = await guardRef.get();
    if (guardSnap.exists()) {
      const prev = guardSnap.val();
      const prevTs = (prev && typeof prev === 'object' && prev.ts) || prev || 0;
      if (Date.now() - Number(prevTs) < 120000) {
        return res.status(200).json({ sent: 0, reason: 'already-nudged' });
      }
    }
    await guardRef.set({ ts: Date.now() });

    const code = (roomData.meta && roomData.meta.code) || room;
    const url = 'https://gin-rummy-nu.vercel.app?room=' + code;

    const tokens = [];
    const tokSnap = await db.ref('pushTokens/' + toUid).get();
    if (tokSnap.exists()) {
      const val = tokSnap.val();
      if (typeof val === 'string') tokens.push(val);
      else if (val && typeof val === 'object') {
        for (const k of Object.keys(val)) {
          const t = val[k];
          if (typeof t === 'string') tokens.push(t);
          else if (t && typeof t.token === 'string') tokens.push(t.token);
        }
      }
    }
    if (!tokens.length) return res.status(200).json({ sent: 0, reason: 'no tokens' });

    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title: 'Your turn at the table', body: 'Tap to play your card.' },
      data: { room: code, url, type: 'nudge', tag: 'gin-rummy-nudge' },
      webpush: { fcm_options: { link: url } },
    });
    return res.status(200).json({ sent: result.successCount, failed: result.failureCount });
  } catch (e) {
    console.error('nudge error', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'nudge failed' });
  }
};
