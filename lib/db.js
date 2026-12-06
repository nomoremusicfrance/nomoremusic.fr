/* Collections du site + contenu initial (repris de data.js au premier chargement). */
const store = require('./store');

const COLS = ['discography', 'unreleased', 'gallery', 'refs', 'agenda'];

/* contenu initial : data.js est chargé comme module (suivi automatiquement par Vercel) */
function defaults() {
  if (!global.window) global.window = {};
  require('../data.js');
  return global.window.NOMORE_DEFAULTS || {};
}

function seed() {
  const def = defaults(), db = {};
  COLS.forEach(function (c) {
    db[c] = {};
    (def[c] || []).forEach(function (row, i) {
      const r = Object.assign({}, row, { order: i });
      db[c]['s' + String(i).padStart(3, '0')] = r;
    });
  });
  return db;
}

/* renvoie { db, seeded } ; seeded = rien d'enregistré pour l'instant */
async function load(fresh) {
  const saved = await store.readDb({ fresh: !!fresh });
  if (saved) { COLS.forEach(function (c) { if (!saved[c]) saved[c] = {}; }); return { db: saved, seeded: false }; }
  return { db: seed(), seeded: true };
}

/* données au format NOMORE_DEFAULTS (tableaux triés, sans le champ « order ») */
function asDefaults(db) {
  const out = {};
  COLS.forEach(function (c) {
    out[c] = Object.keys(db[c] || {}).map(function (id) { return db[c][id]; })
      .sort(function (a, b) { return (a.order || 0) - (b.order || 0); })
      .map(function (r) { const o = Object.assign({}, r); delete o.order; return o; });
  });
  return out;
}

function staticSource() {
  return 'window.NOMORE_DEFAULTS = ' + JSON.stringify(defaults()) + ';';
}

/* ---------- écriture sûre : lecture fraîche → modification → UN put conditionnel ---------- */
const META = ['_rev', '_ids', '_saved'];
/* contenu éditable seul (sans compteur ni date) : sert à détecter les enregistrements identiques */
function canon(state) {
  const o = {};
  Object.keys(state).sort().forEach(function (k) { if (META.indexOf(k) < 0) o[k] = state[k]; });
  return JSON.stringify(o, function (k, v) {
    if (v && typeof v === 'object' && !Array.isArray(v)) { const s = {}; Object.keys(v).sort().forEach(function (x) { s[x] = v[x]; }); return s; }
    return v;
  });
}

/* une seule écriture à la fois par instance (les autres instances sont protégées par la condition ifMatch) */
let _chain = Promise.resolve();
function update(fn, reqId) {
  const run = _chain.then(function () { return doUpdate(fn, reqId); });
  _chain = run.catch(function () {});
  return run;
}

async function doUpdate(fn, reqId) {
  let lastRev = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await store.readDbFull({ fresh: true });
    let state = cur.state ? cur.state : seed();
    COLS.forEach(function (c) { if (!state[c]) state[c] = {}; });
    const rev = state._rev || 0;
    /* conflit « fantôme » : la version n'a pas changé depuis la tentative précédente → la condition ifMatch est mal comprise, on l'ignore */
    if (attempt > 0 && lastRev !== null && lastRev === rev) store.noIfMatch(true);
    lastRev = rev;
    /* même demande déjà enregistrée (double envoi) */
    if (reqId && Array.isArray(state._ids) && state._ids.indexOf(reqId) >= 0) return { changed: false, duplicate: true, rev: rev };
    const before = canon(state);
    fn(state);
    if (canon(state) === before) return { changed: false, unchanged: true, rev: rev };   /* rien de nouveau : aucune écriture */
    state._rev = rev + 1;
    state._saved = new Date().toISOString();
    state._ids = (Array.isArray(state._ids) ? state._ids : []).concat(reqId ? [reqId] : []).slice(-30);
    try {
      await store.writeDb(state, { etag: cur.etag, create: !cur.exists });
      return { changed: true, rev: state._rev, state: state };
    } catch (e) {
      if (!(e && e.code === 'conflict')) throw e;
      /* quelqu'un a écrit entre-temps : on recommence sur la version à jour (les opérations sont rejouées) */
    }
  }
  throw new store.StoreError('conflict', 'Trop de modifications simultanées : réessayez dans un instant.');
}

module.exports = { COLS, load, seed, asDefaults, staticSource, update, canon };
