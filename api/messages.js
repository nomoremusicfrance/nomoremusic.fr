const auth = require('../lib/auth');
const store = require('../lib/store');
const seal = require('../lib/seal');

/* Messages reçus par le formulaire (admin uniquement). Ils sont chiffrés dans le stockage : seul l'admin connecté les lit.
   Coût : UN list() à l'ouverture de l'onglet (résultat gardé 60 s), puis des lectures simples par adresse ; un message déjà lu
   n'est plus relu tant que l'instance reste active. Supprimer un message est gratuit. */
const MSG_RE = /^messages\/[0-9]{14}-[0-9a-f]{16}\.json$/;
const LIST_TTL = 60 * 1000;
let _list = null;                       /* { at, blobs } */
const _read = new Map();                /* « chemin@date d'envoi » → message déchiffré */

async function readAll(blobs) {
  const out = new Array(blobs.length);
  let next = 0;
  async function worker() {
    while (next < blobs.length) {
      const i = next++, b = blobs[i], key = b.pathname + '@' + new Date(b.uploadedAt).getTime();
      let m = _read.get(key);
      if (!m) {
        try {
          const r = await store.httpGet(b.url + (b.url.indexOf('?') < 0 ? '?' : '&') + 'v=' + new Date(b.uploadedAt).getTime(), false);
          const o = r ? seal.open(r.buf) : null;
          m = o && typeof o === 'object' ? o : { unreadable: true };
          if (!m.unreadable) _read.set(key, m);
        } catch (e) { m = { unreadable: true }; }
      }
      out[i] = Object.assign({ id: b.pathname }, m);
    }
  }
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
  return out;
}

module.exports = async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!auth.isAdmin(req)) return res.status(401).json({ error: 'unauthenticated' });
  try {
    if (req.method === 'POST') {
      let b;
      try { b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch (e) { b = {}; }
      const p = String(b.delete || '');
      if (!MSG_RE.test(p)) return res.status(400).json({ error: 'bad_path' });
      await store.delFiles([p]);
      _list = null;
      Array.from(_read.keys()).forEach(function (k) { if (k.indexOf(p + '@') === 0) _read.delete(k); });
      return res.status(200).json({ ok: true });
    }
    if (req.method !== 'GET') return res.status(405).json({ error: 'method' });
    const fresh = !!(req.query && req.query.fresh);
    if (fresh || !_list || Date.now() - _list.at > LIST_TTL) {
      const all = (await store.listBlobs('messages/')).filter(function (x) { return MSG_RE.test(x.pathname); });
      _list = { at: Date.now(), blobs: all };
    }
    const blobs = _list.blobs.slice().sort(function (a, b) { return a.pathname < b.pathname ? 1 : -1; }).slice(0, 150);
    return res.status(200).json({ messages: await readAll(blobs) });
  } catch (e) {
    console.error('messages failed', e && e.message);
    const h = store.httpError(e);
    return res.status(h.status).json(h.body);
  }
};
