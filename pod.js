// ============================================================================
// Solid-pod (solidcommunity.net)
//
// Inloggen bij de pod en versleutelde bestanden lezen/schrijven. Wat er in de
// pod komt (onder /private/docs-p2p/):
//
//   index.txt         -> "Mijn documenten", versleuteld met een wachtwoord dat de
//                        aanbieder niet kent (PBKDF2 -> AES-GCM)
//   docs/<naam>.txt   -> documenten, versleuteld met een uit de link afgeleide
//                        sleutel (zie room.js)
//
// Het #-deel van een link gaat nooit mee naar de aanbieder.
// ============================================================================

import { SolidSession } from './vendor.js';
import * as room from './room.js';

// Houd dit gelijk aan connect-src in de CSP van index.html.
const ISSUER = 'https://solidcommunity.net/';
const POD_DOMAIN = '.solidcommunity.net';
const POD_FOLDER = 'private/docs-p2p/';

const INDEX_FILE = 'index.txt';
const INDEX_AAD = 'pod-index|v1';
// Vast, niet uit het bestand gelezen: anders kan de aanbieder het afzwakken.
const PBKDF2_ITERATIONS = 600_000;
const LINKED_STORAGE_KEY = 'docs-p2p-pod';

export class ConflictError extends Error {}
export class LoginError extends Error {}

// --- Opslag in de browser ----------------------------------------------------

/** Kleine key-value store in IndexedDB; die kan (niet-exporteerbare) CryptoKeys bewaren. */
class Store {
  constructor(name) {
    this.name = name;
    this.db = null;
  }

  async init() {
    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(this.name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this;
  }

  async run(mode, fn) {
    if (!this.db) await this.init();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req.result ?? null);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }

  async setItem(id, value) {
    await this.run('readwrite', (s) => s.put(value, id));
  }

  getItem(id) {
    return this.run('readonly', (s) => s.get(id));
  }

  async deleteItem(id) {
    await this.run('readwrite', (s) => s.delete(id));
  }

  async clear() {
    await this.run('readwrite', (s) => s.clear());
  }

  close() {
    this.db?.close();
    this.db = null;
  }
}

/** Voert fn uit terwijl geen ander tabblad hetzelfde doet. */
export function withLock(name, fn) {
  return navigator.locks ? navigator.locks.request(name, fn) : fn();
}

// --- Inloggen ----------------------------------------------------------------

const keyStore = new Store('docs-p2p-pod-key');
let session = null;
let baseUrl = null;
let indexKey = null; // { webId, salt, key }

function redirectUri() {
  return window.location.origin + window.location.pathname; // nooit met #
}

function getSession() {
  session ??= new SolidSession(
    { client_name: 'Docs P2P', redirect_uris: [redirectUri()] },
    { database: new Store('docs-p2p-pod-session') },
  );
  return session;
}

export function isLinked() {
  try {
    return localStorage.getItem(LINKED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Stuurt de browser naar de aanbieder. */
export function login() {
  return getSession().login(ISSUER, redirectUri());
}

/**
 * Komen we terug van de aanbieder? Geeft dan een promise, anders null.
 * Aanroepen vóór al het andere dat de URL aanpast: de library leest de URL
 * meteen (synchroon), daarna halen we de login-parameters eruit.
 */
export function handleRedirect() {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('state') || !(params.has('code') || params.has('error'))) return null;
  const result = params.has('code')
    ? getSession().handleRedirectFromLogin()
    : Promise.reject(new LoginError(params.get('error')));
  result.catch(() => {}); // start() handelt de fout af
  history.replaceState(null, '', window.location.pathname);
  return result;
}

/** Elk refresh-token werkt maar één keer: nooit in twee tabbladen tegelijk vernieuwen. */
async function refreshLogin() {
  try {
    await withLock('docs-p2p-pod-refresh', () => getSession().restore());
  } catch (e) {
    throw new LoginError(e.message);
  }
}

/** Maakt de sessie klaar voor gebruik. `redirect`: het resultaat van handleRedirect(). */
export async function start(redirect) {
  if (redirect) await redirect;
  else await refreshLogin();
  const s = getSession();
  if (!s.isActive) throw new LoginError('niet ingelogd');

  const url = new URL(s.webId);
  if (url.protocol !== 'https:' || !url.hostname.endsWith(POD_DOMAIN)) {
    throw new LoginError(`onbekende pod: ${url.hostname}`);
  }
  baseUrl = `${url.origin}/${POD_FOLDER}`; // elke pod heeft hier een eigen subdomein
  try {
    localStorage.setItem(LINKED_STORAGE_KEY, '1');
  } catch {
    /* dan alleen voor deze sessie */
  }
}

/** Vergeet de login en de sleutel op dit apparaat. In de pod verandert niets. */
export async function unlink() {
  try {
    localStorage.removeItem(LINKED_STORAGE_KEY);
  } catch {
    /* niet erg */
  }
  indexKey = null;
  baseUrl = null;
  await Promise.allSettled([getSession().logout(), keyStore.clear()]);
}

// --- Bestanden ---------------------------------------------------------------

async function request(path, init = {}) {
  if (!baseUrl) throw new LoginError('niet ingelogd');
  if (getSession().getExpiresIn() < 30) await refreshLogin();
  const res = await getSession().authFetch(baseUrl + path, { ...init, cache: 'no-store' });
  if (res.status === 401) throw new LoginError('login verlopen');
  return res;
}

/** { text, etag }, of null als het bestand niet bestaat. */
export async function get(path) {
  const res = await request(path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`pod: lezen mislukt (${res.status})`);
  return { text: await res.text(), etag: res.headers.get('etag')?.replace(/^W\//, '') || null };
}

/**
 * Schrijft alleen als het bestand nog is zoals `previous` (uit get). Heeft een
 * ander apparaat het intussen gewijzigd, dan volgt een ConflictError.
 */
export async function put(path, text, previous) {
  const headers = { 'Content-Type': 'text/plain' };
  if (!previous) headers['If-None-Match'] = '*';
  else if (previous.etag) headers['If-Match'] = previous.etag;
  const res = await request(path, { method: 'PUT', headers, body: text });
  if (res.status === 412 || res.status === 409) throw new ConflictError('pod: intussen gewijzigd');
  if (!res.ok) throw new Error(`pod: schrijven mislukt (${res.status})`);
}

/** Opnieuw proberen (dus opnieuw lezen en samenvoegen) als een ander apparaat ons voor was. */
export async function retryOnConflict(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ConflictError) || i >= 3) throw e;
    }
  }
}

// --- Index ("Mijn documenten") -----------------------------------------------

async function deriveKey(password, saltHex) {
  const salt = Uint8Array.from(saltHex.match(/../g), (h) => parseInt(h, 16));
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function parseIndexFile(text) {
  const file = JSON.parse(text);
  if (file?.v !== 1 || !/^[0-9a-f]{32}$/.test(file.salt) || typeof file.data !== 'string') throw new Error('pod: onbekend indexformaat');
  return file;
}

async function useKey(salt, key) {
  indexKey = { webId: getSession().webId, salt, key };
  await keyStore.setItem('index', indexKey).catch(() => {}); // anders de volgende keer opnieuw vragen
}

/**
 * Zorgt dat we de sleutel van de index hebben. `askPassword({ isNew, error })`
 * geeft een wachtwoord of null; zonder askPassword vragen we niets.
 */
export async function unlock(askPassword) {
  const stored = await keyStore.getItem('index').catch(() => null);
  const usable = stored?.webId === getSession().webId ? stored : null;
  const current = await get(INDEX_FILE);

  if (!current) {
    if (usable) {
      indexKey = usable;
      return true;
    }
    const password = askPassword ? await askPassword({ isNew: true }) : null;
    if (!password) return false;
    const salt = room.toHex(crypto.getRandomValues(new Uint8Array(16)));
    await useKey(salt, await deriveKey(password, salt));
    return true;
  }

  const file = parseIndexFile(current.text);
  if (usable?.salt === file.salt) {
    try {
      await room.openJSON(usable.key, file.data, INDEX_AAD);
      indexKey = usable;
      return true;
    } catch {
      /* dan het wachtwoord vragen */
    }
  }
  let error = '';
  while (askPassword) {
    const password = await askPassword({ isNew: false, error });
    if (!password) return false;
    const key = await deriveKey(password, file.salt);
    try {
      await room.openJSON(key, file.data, INDEX_AAD);
    } catch {
      error = 'Dat wachtwoord klopt niet.';
      continue;
    }
    await useKey(file.salt, key);
    return true;
  }
  return false;
}

/** { value, file }: value is de ontsleutelde inhoud (of null), file gaat terug naar writeIndex. */
export async function readIndex() {
  const file = await get(INDEX_FILE);
  if (!file) return { value: null, file: null };
  return { value: await room.openJSON(indexKey.key, parseIndexFile(file.text).data, INDEX_AAD), file };
}

export async function writeIndex(value, file) {
  const data = await room.sealJSON(indexKey.key, value, INDEX_AAD);
  await put(INDEX_FILE, JSON.stringify({ v: 1, salt: indexKey.salt, data }), file);
}

/** Maakt van onbekende invoer een geldige lijst met een vaste volgorde. */
export function normalizeFiles(list) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => room.isValidRoomId(f?.id))
    .map((f) => ({
      id: f.id,
      title: String(f.title || '').slice(0, 200),
      titleAt: Number(f.titleAt) || 0,
      openedAt: Number(f.openedAt) || 0,
    }))
    .sort((a, b) => b.openedAt - a.openedAt || (a.id < b.id ? -1 : 1));
}

export function normalizeRemoved(removed) {
  const entries = Object.entries(removed && typeof removed === 'object' ? removed : {});
  return Object.fromEntries(
    entries.filter(([hash, at]) => /^[0-9a-f]{64}$/.test(hash) && Number(at) > 0).map(([hash, at]) => [hash, Number(at)]).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/**
 * Voegt twee lijsten { files, removed } samen. `removed` is { hash: tijdstip };
 * een document dat daarna weer geopend is, komt terug. `hashOf(id)` mag
 * undefined geven (dan geldt het document als niet verwijderd).
 */
export function mergeIndex(a, b, hashOf) {
  const removed = { ...a.removed };
  for (const [hash, at] of Object.entries(b.removed)) removed[hash] = Math.max(removed[hash] || 0, at);

  const files = new Map();
  for (const f of [...a.files, ...b.files]) {
    const known = files.get(f.id);
    if (!known) {
      files.set(f.id, f);
      continue;
    }
    const title = f.titleAt > known.titleAt ? f : known;
    files.set(f.id, { id: f.id, title: title.title, titleAt: title.titleAt, openedAt: Math.max(f.openedAt, known.openedAt) });
  }
  return {
    files: normalizeFiles([...files.values()].filter((f) => !(removed[hashOf(f.id)] >= f.openedAt))),
    removed: normalizeRemoved(removed),
  };
}
