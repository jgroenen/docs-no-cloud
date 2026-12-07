// ============================================================================
// Room-crypto
//
// Het #hash-deel van de URL is het enige geheim. Het gaat nooit naar een
// server (browsers sturen de fragment niet mee). Uit dat geheim leiden we met
// HKDF-SHA256 aparte, onafhankelijke waarden af. Geen daarvan maakt het
// mogelijk de URL terug te rekenen:
//
//   topic/<epoch>      -> publieke Nostr-tag om elkaar te vinden (wisselt per uur)
//   signal-key         -> AES-GCM-key voor presence + WebRTC-signaling
//   snapshot-key       -> AES-GCM-key voor de versleutelde document-back-up
//   snapshot-tag       -> publieke 'd'-tag van de back-up
//   snapshot-nostr-sk  -> gedeelde Nostr-signing-key voor de back-up
//                         (zodat relays alleen de nieuwste versie bewaren)
//   pod-key, pod-file  -> AES-GCM-key en bestandsnaam van de kopie in een Solid-pod
// ============================================================================

const enc = new TextEncoder();
const dec = new TextDecoder();
const FORMAT_VERSION = 1;
const SALT = enc.encode('docs-no-cloud/v1');

// --- Room-ID ---------------------------------------------------------------

/**
 * Nieuw room-ID: 256 bits willekeur als base64url (43 tekens). Dat is even
 * sterk als de AES-256-keys die eruit worden afgeleid, met marge voor aanvallen
 * op veel rooms tegelijk en voor quantumcomputers (Grover halveert het aantal bits).
 */
export function newRoomId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Minimaal ~128 bits, zodat bestaande links blijven werken: base64url van 22+
 * tekens, of hex van 32+ tekens (oude links waren UUID's zonder streepjes).
 */
export function isValidRoomId(id) {
  if (typeof id !== 'string') return false;
  if (/^[0-9a-f]+$/i.test(id)) return id.length >= 32;
  return /^[A-Za-z0-9_-]{22,}$/.test(id);
}

// --- Afleiden ----------------------------------------------------------------

export async function deriveRoom(roomId) {
  const base = await crypto.subtle.importKey('raw', enc.encode(roomId), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const params = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode(info) });
  const bits = async (info) => new Uint8Array(await crypto.subtle.deriveBits(params(info), base, 256));
  const aesKey = (info) =>
    crypto.subtle.deriveKey(params(info), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

  const topicCache = new Map();
  return {
    signalKey: await aesKey('signal-key'),
    snapshotKey: await aesKey('snapshot-key'),
    snapshotTag: toHex(await bits('snapshot-tag')),
    snapshotSecretKey: await bits('snapshot-nostr-sk'),
    podKey: await aesKey('pod-key'),
    podFile: toHex(await bits('pod-file')), // los van snapshot-tag: niet te koppelen aan Nostr
    async topicFor(epoch) {
      if (!topicCache.has(epoch)) topicCache.set(epoch, toHex(await bits(`topic/${epoch}`)));
      return topicCache.get(epoch);
    },
  };
}

// --- Versleutelen ------------------------------------------------------------
// Formaat: base64( version(1) | iv(12) | AES-GCM-ciphertext+tag )
// `aad` koppelt de ciphertext aan zijn context (afzender, ontvanger, tag), zodat
// een bericht niet in een andere context kan worden hergebruikt.

export async function seal(key, plaintext, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, plaintext),
  );
  const out = new Uint8Array(1 + iv.length + ct.length);
  out[0] = FORMAT_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + iv.length);
  return toBase64(out);
}

/** Gooit een fout als de sleutel, de context of de inhoud niet klopt. */
export async function open(key, sealed, aad) {
  const data = fromBase64(sealed);
  if (data.length < 1 + 12 + 16 || data[0] !== FORMAT_VERSION) throw new Error('unsupported format');
  const iv = data.subarray(1, 13);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, data.subarray(13)),
  );
}

export const sealJSON = (key, value, aad) => seal(key, enc.encode(JSON.stringify(value)), aad);
export const openJSON = async (key, sealed, aad) => JSON.parse(dec.decode(await open(key, sealed, aad)));

/** Snapshot: eerst gzip, dan versleutelen. */
export async function sealSnapshot(key, bytes, aad) {
  return seal(key, await gzip(bytes), aad);
}

export async function openSnapshot(key, sealed, aad) {
  return gunzip(await open(key, sealed, aad));
}

// --- Helpers -----------------------------------------------------------------

export async function sha256Hex(text) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function fromBase64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
