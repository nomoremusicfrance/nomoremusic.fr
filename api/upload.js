const auth = require('../lib/auth');
const store = require('../lib/store');

/* Envoi de fichiers (admin) : le navigateur découpe en morceaux ≤ 3,5 Mo (limite de 4,5 Mo par requête Vercel). */
const MAX_TOTAL = 40 * 1024 * 1024;
const TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac'
};
const ID_RE = /^[a-z0-9]{8,40}$/;

async function readBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

module.exports = async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!auth.isAdmin(req)) return res.status(401).json({ error: 'unauthenticated' });
  const q = req.query || {};
  const id = String(q.id || ''), i = parseInt(q.i, 10), n = parseInt(q.n, 10), total = parseInt(q.total, 10) || 0;
  const type = String(q.type || '').toLowerCase();
  const ext = TYPES[type];
  if (!ID_RE.test(id) || !(i >= 0) || !(n >= 1) || i >= n || n > 16 || !ext) return res.status(400).json({ error: 'bad_request' });
  if (total > MAX_TOTAL) return res.status(413).json({ error: 'too_large' });
  try {
    const part = await readBody(req);
    if (!part.length) return res.status(400).json({ error: 'empty' });
    const pathname = 'assets/' + id + '.' + ext;
    if (n === 1) {
      const r = await store.putFile(pathname, part, type);           /* 1 écriture */
      return res.status(200).json({ url: r.url });
    }
    /* gros fichier : n morceaux. Les n-1 premiers sont mis de côté (1 écriture chacun), le dernier arrive avec la requête finale :
       on relit les morceaux par leur adresse (lecture simple, pas de list), on assemble et on écrit le fichier (1 écriture), puis on
       supprime les morceaux (gratuit). Total : n écritures. */
    const tmp = function (k) { return 'tmp/' + id + '/' + String(k).padStart(2, '0'); };
    if (i < n - 1) {
      const r = await store.putFile(tmp(i), part, 'application/octet-stream');
      return res.status(200).json({ ok: true, part: i, url: r.url });
    }
    const parts = [];
    for (let k = 0; k < n - 1; k++) {
      let b = null;
      for (let t = 0; t < 3 && !b; t++) { b = await store.getFile(tmp(k)); if (!b) await new Promise(function (r) { setTimeout(r, 300 * (t + 1)); }); }
      if (!b) return res.status(409).json({ error: 'missing_part', part: k });
      parts.push(b);
    }
    parts.push(part);
    const whole = Buffer.concat(parts);
    if (whole.length > MAX_TOTAL) return res.status(413).json({ error: 'too_large' });
    const r = await store.putFile(pathname, whole, type);
    const names = []; for (let k = 0; k < n - 1; k++) names.push(tmp(k));
    store.delFiles(names).catch(function () {});
    return res.status(200).json({ url: r.url });
  } catch (e) {
    console.error('upload failed', e && e.message);
    const h = store.httpError(e);
    h.body.message = 'Fichier NON envoyé. ' + h.body.message;
    return res.status(h.status).json(h.body);
  }
};
