/* Stockage du site : Vercel Blob (connexion OIDC ou jeton), jamais le disque de la fonction en production.
   Conçu pour le quota GRATUIT (2 000 opérations avancées / mois) : voir la section « Économie d'opérations » plus bas.

   Authentification, par ordre de priorité :
   1. un jeton « read-write » s'il existe (BLOB_READ_WRITE_TOKEN, ou <PRÉFIXE>_READ_WRITE_TOKEN) ;
   2. la connexion OIDC de Vercel : l'identifiant du stockage (NOMORE_STORE_ID, puis BLOB_STORE_ID, puis tout <PRÉFIXE>_STORE_ID)
      est passé au SDK, qui récupère lui-même le jeton OIDC fourni par Vercel à chaque requête.
   Si rien n'est configuré, toutes les opérations échouent avec une erreur explicite (aucun stockage de secours). */
const fs = require('fs');
const path = require('path');

const ENV = process.env;
const ON_VERCEL = !!(ENV.VERCEL || ENV.VERCEL_ENV);
/* mode « dossier local » : uniquement pour les tests en développement, demandé explicitement, et jamais sur Vercel */
const LOCAL_DIR = (!ON_VERCEL && ENV.NOMORE_LOCAL_STORE && ENV.NOMORE_LOCAL_DIR) ? ENV.NOMORE_LOCAL_DIR : null;

/* ---------- erreurs lisibles ---------- */
class StoreError extends Error {
  constructor(code, message, cause) { super(message); this.name = 'StoreError'; this.code = code; this.cause = cause; }
}
/* message technique nettoyé : jamais de jeton ni d'identifiant long dans une réponse */
function safe(v) {
  return String((v && v.message) || v || 'erreur inconnue').replace(/\s+/g, ' ')
    .replace(/[A-Za-z0-9_\-.]{40,}/g, '…').slice(0, 200);
}
const NOT_CONFIGURED = 'Le stockage Vercel Blob n’est pas configuré pour ce projet : aucun identifiant de stockage (NOMORE_STORE_ID / BLOB_STORE_ID) ni jeton '
  + '(BLOB_READ_WRITE_TOKEN) n’est disponible. Vérifiez dans Vercel (Storage) que le stockage est connecté à ce projet et à cet environnement, puis redéployez.';
function wrap(action, e) {
  if (e instanceof StoreError) return e;
  return new StoreError('storage_error', 'Le stockage Vercel Blob a refusé l’opération (' + action + ') : ' + safe(e), e);
}

/* ---------- identifiants ---------- */
function firstEnd(suffix) {
  const k = Object.keys(ENV).filter(function (n) { return n.slice(-suffix.length) === suffix && ENV[n]; }).sort()[0];
  return k ? ENV[k] : '';
}
function nameOf(names, suffix) {
  for (const n of names) if (ENV[n]) return n;
  return Object.keys(ENV).filter(function (n) { return n.slice(-suffix.length) === suffix && ENV[n]; }).sort()[0] || '';
}
/* noms des variables utilisées (jamais leur valeur) : affichés par le diagnostic */
function tokenName() { return nameOf(['BLOB_READ_WRITE_TOKEN', 'NOMORE_READ_WRITE_TOKEN'], '_READ_WRITE_TOKEN'); }
/* NOMORE_STORE_ID (stockage public « nomoremusic-public ») passe avant BLOB_STORE_ID : si un second stockage (privé) est aussi connecté au projet, il est ignoré */
function storeIdName() { return nameOf(['NOMORE_STORE_ID', 'BLOB_STORE_ID'], '_STORE_ID'); }
function storeIdCount() { return Object.keys(ENV).filter(function (n) { return /_STORE_ID$/.test(n) && ENV[n]; }).length; }
function token() { const n = tokenName(); return n ? String(ENV[n]).trim() : ''; }
function storeId() { const n = storeIdName(); return n ? String(ENV[n]).trim() : ''; }

/* 'token' | 'oidc' | 'local' | 'none' */
function mode() {
  if (LOCAL_DIR) return 'local';
  if (token()) return 'token';
  if (storeId()) return 'oidc';
  return 'none';
}
function creds() {
  const m = mode();
  if (m === 'token') return { token: token() };
  if (m === 'oidc') return { storeId: storeId() };
  throw new StoreError('not_configured', NOT_CONFIGURED);
}


/* =====================================================================================================
   Économie d'opérations Vercel Blob (quota gratuit : 2 000 opérations « avancées » par mois)
   - avancée = put (écriture), list, copy      - simple = lecture d'un fichier par son adresse (si absent du cache), head
   - del = gratuit
   Règles suivies par ce fichier :
   1. LIRE ne coûte jamais d'opération avancée : on lit les fichiers par leur adresse fixe (jamais de list()).
   2. ÉCRIRE = un seul put (aucun ménage, aucune relecture, aucun fichier de test).
   3. Le site public ne lit le stockage qu'au plus une fois toutes les 30 s par instance, et la réponse est
      mise en cache par Vercel (voir api/data.js, api/data-js.js).
   ===================================================================================================== */

/* ---------- compteur d'opérations (pour le bilan affiché par /api/health, depuis le démarrage de l'instance) ---------- */
const OPS = { advanced: 0, simple: 0, since: Date.now(), by: {} };
function count(kind, name) { OPS[kind]++; OPS.by[name] = (OPS.by[name] || 0) + 1; }
function opsSnapshot() { return JSON.parse(JSON.stringify(OPS)); }

let _blob = null;
async function blob() {
  if (_blob) return _blob;
  if (!ON_VERCEL && global.__NOMORE_BLOB_SDK) { _blob = global.__NOMORE_BLOB_SDK; return _blob; }   /* tests uniquement */
  try { _blob = await import('@vercel/blob'); }
  catch (e) { throw new StoreError('storage_error', 'Le module @vercel/blob est introuvable : vérifiez que package.json est bien sur GitHub (dépendance @vercel/blob).', e); }
  return _blob;
}

function localFile(p) {
  const f = path.join(LOCAL_DIR, p);
  if (f.indexOf(LOCAL_DIR) !== 0) throw new Error('chemin invalide');
  return f;
}

/* ---------- adresse publique des fichiers ----------
   https://<identifiant>.public.blob.vercel-storage.com/<chemin>. Avec addRandomSuffix:false l'adresse d'un fichier est toujours la même :
   on la reconstruit au lieu de la demander à list(). Variable facultative NOMORE_BLOB_BASE = https://<identifiant>.public.blob.vercel-storage.com
   (visible dans Vercel → Storage → l'adresse de n'importe quel fichier). Si l'adresse reconstruite est fausse, elle est corrigée toute seule
   (un list() unique), puis gardée en mémoire. */
let _base = ENV.NOMORE_BLOB_BASE ? String(ENV.NOMORE_BLOB_BASE).trim().replace(/\/+$/, '') : null;
let _baseOk = !!_base;
function deriveBase() {
  let id = '';
  const m = /^vercel_blob_rw_([A-Za-z0-9]+)_/.exec(token());
  if (m) id = m[1]; else if (storeId()) id = storeId().replace(/^store_/i, '');
  return id ? 'https://' + id.toLowerCase() + '.public.blob.vercel-storage.com' : null;
}
function learnBase(url) {
  const m = /^(https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com)\//i.exec(String(url || ''));
  if (m) { _base = m[1]; _baseOk = true; }
}
function baseUrl() { if (!_base) _base = deriveBase(); return _base; }

/* ---------- lecture d'un fichier par son adresse (opération SIMPLE, jamais avancée) ---------- */
async function httpGet(url, fresh) {
  const u = fresh ? url + (url.indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now() : url;
  count('simple', 'lecture');
  const r = await fetch(u, fresh ? { cache: 'no-store' } : {});
  if (r.status === 404) return null;
  if (!r.ok) {
    throw new Error(r.status === 403 || r.status === 429
      ? 'lecture refusée (' + r.status + ') : le quota gratuit de Vercel Blob est peut-être dépassé'
      : 'lecture impossible (' + r.status + ')');
  }
  return { buf: Buffer.from(await r.arrayBuffer()), etag: r.headers.get('etag') || null };
}

/* liste (opération AVANCÉE : utilisée seulement pour la migration unique de l'ancienne base et pour la liste des messages) */
async function listBlobs(prefix) {
  creds();
  const out = [];
  try {
    const sdk = await blob(), c = creds();
    let cursor;
    do {
      count('advanced', 'list');
      const r = await sdk.list(Object.assign({ prefix: prefix, limit: 1000, cursor: cursor }, c));
      r.blobs.forEach(function (b) { out.push(b); });
      cursor = r.hasMore ? r.cursor : undefined;
    } while (cursor);
  } catch (e) { throw wrap('lecture de la liste', e); }
  out.forEach(function (b) { learnBase(b.url); });
  return out;
}
async function findBlob(prefix, exact) {
  return (await listBlobs(prefix)).filter(function (b) { return !exact || b.pathname === exact; });
}

/* lit un chemin ; null si le fichier n'existe pas. */
async function readPath(pathname, fresh, o) {
  if (mode() === 'local') {
    const f = localFile(pathname);
    return fs.existsSync(f) ? { buf: fs.readFileSync(f), etag: String(fs.statSync(f).mtimeMs) } : null;
  }
  creds();
  const b = baseUrl();
  if (b) {
    try {
      const r = await httpGet(b + '/' + pathname, fresh);
      if (r) { _baseOk = true; return r; }
      if (_baseOk || (o && o.noDiscover)) return null;   /* adresse confirmée : le fichier n'existe simplement pas */
    } catch (e) { if (_baseOk) throw wrap('lecture de ' + pathname, e); if (o && o.noDiscover) return null; }
  }
  /* adresse non confirmée : un seul list() pour la découvrir (puis plus jamais) */
  const found = await findBlob(pathname, pathname);
  if (!found.length) { _baseOk = true; return null; }
  try { return await httpGet(found[0].url, fresh); } catch (e) { throw wrap('lecture de ' + pathname, e); }
}

/* ---------- écriture d'un fichier : UN put (opération avancée) ---------- */
async function putFile(pathname, buffer, contentType, cacheSeconds, extra) {
  if (mode() === 'local') {
    const f = localFile(pathname);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, buffer);
    return { url: '/_local/' + pathname };
  }
  try {
    const sdk = await blob();
    count('advanced', 'put');
    const r = await sdk.put(pathname, buffer, Object.assign({
      access: 'public', addRandomSuffix: false, allowOverwrite: true,
      contentType: contentType || 'application/octet-stream',
      cacheControlMaxAge: cacheSeconds || 60 * 60 * 24 * 365
    }, extra || {}, creds()));
    learnBase(r.url);
    return { url: r.url };
  } catch (e) { throw wrap('écriture de ' + pathname, e); }
}

async function getFile(pathname) {
  const r = await readPath(pathname, true);
  return r ? r.buf : null;
}

/* suppression (gratuite) : par adresse complète si on la connaît, sinon par chemin */
async function delUrls(list) {
  list = (list || []).filter(Boolean);
  if (!list.length) return;
  if (mode() === 'local') {
    list.forEach(function (p) { try { fs.unlinkSync(localFile(String(p).replace(/^\/_local\//, ''))); } catch (e) {} });
    return;
  }
  try { const sdk = await blob(); await sdk.del(list, creds()); } catch (e) { throw wrap('suppression', e); }
}
async function delFiles(pathnames) {
  const b = _baseOk ? _base : null;
  return delUrls((pathnames || []).map(function (p) { return b ? b + '/' + p : p; }));
}

/* ---------- base de données : UN seul document JSON « db/site.json » ----------
   {  discography:{id:{…}}, unreleased:{…}, gallery:{…}, refs:{…}, agenda:{…},  _rev: n, _ids:[…], _saved: date }
   - lecture : par adresse fixe (simple). Admin = toujours la dernière version ; site public = mémoire 30 s (+ cache Vercel).
   - écriture : lecture fraîche → modification → UN put conditionnel (ifMatch = version lue) : si quelqu'un a écrit entre-temps,
     Vercel refuse l'écriture (aucune perte) et on recommence sur la version à jour (voir lib/db.js).
   - migration : tant que db/site.json n'existe pas, on lit l'ancienne base (db/v-….json, la plus récente) — jamais effacée. */
const DB_PATH = 'db/site.json';
const LEGACY_RE = /^db\/(v-[0-9]{15}-[a-f0-9]+|data)\.json$/;
const PUBLIC_TTL = 30 * 1000;
const LEGACY_TTL = 60 * 60 * 1000;
let _mem = null;      /* { state, at } : dernière version vue par cette instance */
let _legacy = null;   /* { state, at } : ancienne base (ne change plus), mise en mémoire une heure */
let _ifMatchOff = false;

async function readLegacy(prelisted) {
  if (_legacy && Date.now() - _legacy.at < LEGACY_TTL) return _legacy.state;
  const all = (prelisted || await listBlobs('db/')).filter(function (b) { return LEGACY_RE.test(b.pathname); })
    .sort(function (a, b) { return a.pathname < b.pathname ? 1 : -1; });
  const cur = all[0];
  if (!cur) { _legacy = { state: null, at: Date.now() }; return null; }
  let r;
  try { r = await httpGet(cur.url, false); } catch (e) { throw wrap('lecture de la base', e); }
  if (!r) throw wrap('lecture de la base', new Error('fichier introuvable'));
  let state;
  try { state = JSON.parse(r.buf.toString('utf8')); } catch (e) { throw wrap('lecture de la base', e); }
  _legacy = { state: state, at: Date.now() };
  return state;
}

/* → { state|null, etag|null, exists:boolean } */
async function readDbFull(opts) {
  const fresh = !!(opts && opts.fresh);
  if (!fresh && _mem && Date.now() - _mem.at < PUBLIC_TTL) return { state: _mem.state, etag: null, exists: !_mem.legacy, cached: true };
  let r = await readPath(DB_PATH, fresh, { noDiscover: true });
  let prelisted = null;
  if (!r && mode() !== 'local' && !_baseOk && !(_legacy && Date.now() - _legacy.at < LEGACY_TTL)) {
    /* adresse reconstruite non confirmée : UN list() la confirme (et trouve db/site.json s'il existe déjà) */
    prelisted = await listBlobs('db/');
    if (prelisted.length) _baseOk = true;
    const site = prelisted.filter(function (b) { return b.pathname === DB_PATH; })[0];
    if (site) { try { r = await httpGet(site.url, fresh); } catch (e) { throw wrap('lecture de la base', e); } }
  }
  if (r) {
    let state;
    try { state = JSON.parse(r.buf.toString('utf8')); } catch (e) { throw wrap('lecture de la base', e); }
    _mem = { state: state, at: Date.now() };
    return { state: state, etag: r.etag, exists: true };
  }
  /* pas encore de db/site.json : première utilisation depuis la migration → ancienne base (copie, jamais modifiée) */
  const old = mode() === 'local' ? null : await readLegacy(prelisted);
  const copy = old ? JSON.parse(JSON.stringify(old)) : null;
  if (!fresh) _mem = { state: copy, at: Date.now(), legacy: true };      /* évite de relire db/site.json (encore absent) à chaque visite */
  return { state: copy, etag: null, exists: false };
}
async function readDb(opts) { return (await readDbFull(opts)).state; }

function isPrecondition(e) {
  return !!e && (e.name === 'BlobPreconditionFailedError' || /precondition|if-?match|etag|already exists|412/i.test(String(e.message || '')));
}
function noIfMatch(v) { _ifMatchOff = v !== false; }

/* écrit le document (UN put). opts.etag : version lue (écriture conditionnelle) ; opts.create : le fichier ne doit pas exister encore. */
async function writeDb(obj, opts) {
  opts = opts || {};
  const body = Buffer.from(JSON.stringify(obj));
  const extra = {};
  if (opts.create) extra.allowOverwrite = false;
  else if (opts.etag && !_ifMatchOff && mode() !== 'local') extra.ifMatch = opts.etag;
  try { await putFile(DB_PATH, body, 'application/json', 60, extra); }
  catch (e) {
    if (e instanceof StoreError && isPrecondition(e.cause)) throw new StoreError('conflict', 'Le contenu a été modifié ailleurs pendant l’enregistrement.', e.cause);
    throw e;
  }
  _mem = { state: obj, at: Date.now() };
}

/* liste des fichiers dont le chemin commence par prefix (chemins seulement) */
async function listFiles(prefix) {
  if (mode() === 'local') {
    const dir = localFile(prefix.replace(/\/[^/]*$/, '') || '.');
    if (!fs.existsSync(dir)) return [];
    const base = prefix.replace(/[^/]*$/, '');
    return fs.readdirSync(dir).map(function (n) { return base + n; }).filter(function (p) { return p.indexOf(prefix) === 0; });
  }
  return (await listBlobs(prefix)).map(function (b) { return b.pathname; });
}

/* ---------- diagnostic (admin) : LECTURE SEULE, aucune écriture, aucun list ---------- */
async function selfTest() {
  const out = { mode: mode(), ok: false, store: storeId() ? storeId().slice(0, 9) + '…' : null, steps: [],
    variables: { jeton: tokenName() || null, identifiantStockage: storeIdName() || null } };
  if (tokenName() && storeIdName()) out.attention = 'Le jeton ' + tokenName() + ' existe : il a priorité sur la connexion OIDC (' + storeIdName() + '). S’il appartient à un autre stockage, les modifications partent dans ce stockage-là.';
  if (storeIdCount() > 1) out.avertissement = 'Plusieurs stockages Blob sont connectés au projet (' + storeIdCount() + ') : ' + storeIdName() + ' est utilisé. Si une erreur « private store » apparaît, déconnectez le stockage privé dans Vercel → Storage.';
  try {
    creds();
    const r = await readDbFull({ fresh: false }); out.steps.push('lecture');
    const db = r.state;
    out.db = db ? { saved: true, migrated: r.exists, rev: db._rev || 0, rows: Object.keys(db).filter(function (c) { return c.charAt(0) !== '_'; })
      .reduce(function (a, c) { a[c] = Object.keys(db[c] || {}).length; return a; }, {}) } : { saved: false };
    out.operations = opsSnapshot();
    out.ok = true;
  } catch (e) {
    const w = e instanceof StoreError ? e : wrap('test', e);
    out.error = w.code; out.message = w.message;
  }
  return out;
}

/* réponse d'API pour une erreur de stockage */
function httpError(e) {
  if (e instanceof StoreError) {
    return { status: e.code === 'not_configured' ? 503 : (e.code === 'conflict' ? 409 : 502),
      body: { error: e.code === 'not_configured' ? 'storage_not_configured' : (e.code === 'conflict' ? 'conflict' : 'storage_error'), message: e.message } };
  }
  return { status: 500, body: { error: 'server_error', message: 'Erreur inattendue du serveur : ' + safe(e) } };
}

module.exports = {
  mode, USE_BLOB: !LOCAL_DIR, LOCAL_DIR, StoreError,
  readDb, readDbFull, writeDb, noIfMatch, putFile, getFile, delFiles, delUrls, findBlob, listBlobs, listFiles, readPath, httpGet,
  baseUrl, selfTest, httpError, opsSnapshot, learnBase
};
