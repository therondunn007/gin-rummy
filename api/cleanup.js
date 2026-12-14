// Deletes multiplayer rooms nobody has been in for a while.
// Runs on Vercel Cron (daily, 09:00 UTC). Triggered only by Vercel Cron:
// it checks the CRON_SECRET bearer token Vercel sends with cron requests.
const admin = require('firebase-admin');

const STALE_MS = 2 * 60 * 60 * 1000; // 2 hours with no human presence
const DB_URL = 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com';

function getApp() {
  if (admin.apps.length) return admin.apps[0];
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT not configured');
  }
  let sa;
  try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT); }
  catch (e) { throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON'); }
  if (!sa || !sa.project_id || !sa.client_email || !sa.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT not configured');
  }
  return admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: DB_URL,
  });
}

module.exports = async (req, res) => {
  // Only Vercel Cron may trigger this.
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(500).json({ error: 'CRON_SECRET not configured' });
  if (req.headers.authorization !== 'Bearer ' + secret) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const db = getApp().database();
    const snap = await db.ref('ginRummyRooms').get();
    const rooms = snap.val() || {};
    const now = Date.now();
    const deleted = [];
    const kept = [];
    for (const code of Object.keys(rooms)) {
      const room = rooms[code] || {};
      const meta = room.meta || {};
      // Newest sign of human life: any presence heartbeat, else room creation.
      let lastSeen = typeof meta.createdAt === 'number' ? meta.createdAt : 0;
      const presence = room.presence || {};
      const presenceSeats = Object.keys(presence);
      for (const seat of presenceSeats) {
        const ls = presence[seat] && presence[seat].lastSeen;
        if (typeof ls === 'number' && ls > lastSeen) lastSeen = ls;
      }
      if (!lastSeen) {
        // No timestamp anywhere. A room with anyone present may be
        // mid-creation, so leave it; a room with no presence at all and
        // no creation time is abandoned debris (e.g. a failed create
        // that left only a hands node) — delete it.
        if (presenceSeats.length > 0) { kept.push(code); continue; }
        await db.ref('ginRummyRooms/' + code).remove();
        deleted.push(code);
        console.log('cleanup: deleted room with no meta or presence ' + code);
        continue;
      }
      if (now - lastSeen > STALE_MS) {
        await db.ref('ginRummyRooms/' + code).remove();
        deleted.push(code);
        console.log('cleanup: deleted stale room ' + code);
      } else {
        kept.push(code);
      }
    }
    return res.status(200).json({ checked: Object.keys(rooms).length, deleted, kept });
  } catch (e) {
    // Code/message only — never key material. A dedicated push service
    // account without RTDB write (roles/firebasedatabase.admin) fails
    // here too, since cleanup shares FIREBASE_SERVICE_ACCOUNT.
    const detail = String((e && (e.code || e.message)) || 'unknown').slice(0, 200);
    console.error('cleanup failed', detail);
    return res.status(500).json({ error: 'cleanup failed: ' + detail });
  }
};
