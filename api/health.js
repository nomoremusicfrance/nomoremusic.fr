const auth = require('../lib/auth');
const store = require('../lib/store');

/* Diagnostic du stockage (admin uniquement) : LECTURE SEULE — aucune écriture, aucun fichier de test.
   Indique l'état de la base et le nombre d'opérations Blob faites par cette instance depuis son démarrage. */
module.exports = async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!auth.isAdmin(req)) return res.status(401).json({ error: 'unauthenticated' });
  const r = await store.selfTest();
  res.status(r.ok ? 200 : 503).json(r);
};
