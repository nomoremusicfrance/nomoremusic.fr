const db = require('../lib/db');
const auth = require('../lib/auth');
const store = require('../lib/store');

/* Lecture publique : alimente le site (et l'admin).
   - Admin connecté : toujours la dernière version enregistrée, sans cache.
   - Visiteurs : la réponse est mise en cache par Vercel (30 s, puis servie périmée au plus 2 min pendant qu'elle se renouvelle),
     donc le stockage n'est lu qu'à de rares occasions — et jamais écrit. Une modification apparaît sur le site en moins de 2 à 3 minutes. */
module.exports = async function (req, res) {
  if (req.method !== 'GET') { res.setHeader('Cache-Control', 'no-store'); return res.status(405).json({ error: 'method' }); }
  const admin = auth.isAdmin(req);
  const fresh = admin;   /* seul l'admin connecté contourne le cache : un visiteur ne peut pas forcer de lecture du stockage */
  res.setHeader('Cache-Control', fresh ? 'no-store' : 'public, s-maxage=30, stale-while-revalidate=120');
  try {
    const r = await db.load(fresh);
    const out = {};
    db.COLS.forEach(function (c) {
      out[c] = Object.keys(r.db[c] || {}).map(function (id) { return { id: id, data: r.db[c][id] }; });
    });
    res.setHeader('X-Nomore-Source', r.seeded ? 'defaults' : 'blob');
    res.status(200).json({ collections: out, seeded: r.seeded });
  } catch (e) {
    console.error('read failed', e && e.message);
    res.setHeader('Cache-Control', 'no-store');
    const h = store.httpError(e);
    /* le détail n'est donné qu'à l'administrateur connecté */
    const body = { error: 'read_failed' };
    if (admin) { body.error = h.body.error; body.message = h.body.message; }
    res.status(h.status).json(body);
  }
};
