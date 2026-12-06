const auth = require('../lib/auth');
const db = require('../lib/db');
const store = require('../lib/store');

const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const REQ_RE = /^[A-Za-z0-9_-]{6,48}$/;
/* un fichier envoyé depuis l'admin : https://<stockage>.public.blob.vercel-storage.com/assets/<nom> */
const BLOB_URL = /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/assets\/[A-Za-z0-9_.-]+$/i;

function bad(status, error) { const e = new Error(error); e.http = status; e.body = { error: error }; return e; }

/* Écriture (admin uniquement) : { ops:[{op:'set'|'delete', col, id, data}], reqId }
   Un seul enregistrement (un put) par requête, quel que soit le nombre d'opérations ; rien n'est écrit si le résultat est identique
   à ce qui est déjà enregistré, ni si la même requête (reqId) a déjà été enregistrée. */
module.exports = async function (req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!auth.isAdmin(req)) return res.status(401).json({ error: 'unauthenticated' });
  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); }
  catch (e) { return res.status(400).json({ error: 'bad_json', message: 'Requête illisible.' }); }
  const ops = Array.isArray(body.ops) ? body.ops : [];
  if (!ops.length || ops.length > 500) return res.status(400).json({ error: 'bad_ops' });
  const reqId = REQ_RE.test(String(body.reqId || '')) ? String(body.reqId) : '';

  /* validation avant toute lecture du stockage */
  try {
    for (const o of ops) {
      if (!o || db.COLS.indexOf(o.col) < 0 || !ID_RE.test(String(o.id))) throw bad(400, 'bad_target');
      if (o.op === 'delete') continue;
      if (o.op !== 'set' || !o.data || typeof o.data !== 'object' || Array.isArray(o.data)) throw bad(400, 'bad_op');
      if (JSON.stringify(o.data).length > 200000) throw bad(413, 'too_large');
    }
  } catch (e) { return res.status(e.http || 400).json(e.body || { error: 'bad_op' }); }

  try {
    const oldAudio = new Set();   /* fichiers audio d'Unreleased supprimés ou remplacés par cette opération */
    const r = await db.update(function (state) {
      oldAudio.clear();
      for (const o of ops) {
        const prev = state[o.col] && state[o.col][o.id];
        if (o.col === 'unreleased' && prev && prev.src && (o.op === 'delete' || (o.data && o.data.src !== prev.src))) oldAudio.add(prev.src);
        if (o.op === 'delete') delete state[o.col][o.id];
        else state[o.col][o.id] = o.data;
      }
    }, reqId);
    /* ménage gratuit (del) : le fichier audio remplacé ou supprimé ne doit plus rester accessible */
    if (r.changed && r.state) {
      try {
        const still = JSON.stringify(r.state);
        const gone = [];
        oldAudio.forEach(function (src) { if (BLOB_URL.test(String(src)) && still.indexOf(src) < 0) gone.push(src); });
        if (gone.length) await store.delUrls(gone);
      } catch (e) { console.error('audio cleanup failed', e && e.message); }
    }
    res.status(200).json({ ok: true, rev: r.rev, changed: !!r.changed, duplicate: !!r.duplicate });
  } catch (e) {
    console.error('db write failed', e && e.message);
    const h = store.httpError(e);
    h.body.message = 'Modification NON enregistrée. ' + h.body.message;
    res.status(h.status).json(h.body);
  }
};
