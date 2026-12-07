// ============================================================================
// Docs P2P: lokaal-eerst, peer-to-peer samenwerken
//
//  - Yjs (CRDT) voor het document, IndexedDB voor de lokale kopie
//  - Nostr alleen voor: elkaar vinden (presence), WebRTC-signaling, en (alleen
//    als je daar expliciet voor kiest) een versleutelde kopie van het document
//  - WebRTC DataChannels voor de live synchronisatie
//
// Alles wat over Nostr gaat is versleuteld met sleutels die uit het #hash-deel
// van de URL zijn afgeleid (zie room.js). Relays zien alleen willekeurige tags,
// tijdelijke pubkeys en ciphertext.
// ============================================================================

import { Y, IndexeddbPersistence, SimplePool, finalizeEvent, generateSecretKey, getPublicKey, DOMPurify } from './vendor.js';
import * as room from './room.js';
import * as pod from './pod.js';

// Terug van inloggen bij de pod? Moet vóór alles wat de URL aanpast.
const podRedirect = pod.handleRedirect();

// ----------------------------------------------------------------------------
// Configuratie
// ----------------------------------------------------------------------------

// Houd deze lijst gelijk aan connect-src in de CSP van index.html.
// Getest (nov 2026): ephemeral events worden live doorgegeven en een snapshot
// van 50 KB wordt bewaard. Niet geschikt: relay.primal.net (geeft ephemeral
// events niet door), relay.damus.io (gaf 503), relay.nostr.band (aggregator).
const NOSTR_RELAYS = ['wss://nos.lol', 'wss://relay.snort.social', 'wss://nostr.mom', 'wss://relay.nostr.net'];

const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];

// Ephemeral kinds (20000-29999): relays sturen ze door maar slaan ze niet op.
const KIND_PRESENCE = 21078;
const KIND_SIGNAL = 21079;
// Parameterized replaceable (NIP-78): relay bewaart per (pubkey, d-tag) alleen de nieuwste.
const KIND_SNAPSHOT = 30078;

const PRESENCE_INTERVAL_MS = 30_000;
const TOPIC_EPOCH_MS = 60 * 60 * 1000; // presence-tag wisselt elk uur
const MAX_EVENT_AGE_S = 120; // oudere presence/signals negeren
const PEER_CONNECT_TIMEOUT_MS = 30_000;
const ICE_GATHER_TIMEOUT_MS = 3_000;
const SNAPSHOT_MAX_CHARS = 60_000; // veel relays weigeren events boven ~64 KB
const SNAPSHOT_QUERY_WAIT_MS = 4_000;

// Alleen de opmaak die de editor zelf kan maken. Geen attributen: dus geen
// on*-handlers, geen style, geen links.
const SANITIZE_CONFIG = {
  ALLOWED_TAGS: ['p', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code'],
  ALLOWED_ATTR: [],
};

// ----------------------------------------------------------------------------
// State
// ----------------------------------------------------------------------------

let roomId;
let keys; // afgeleide sleutels/tags, zie room.deriveRoom
let shortId; // weergave-ID (afgeleid, niet het geheim zelf)

let doc;
let yText;
let yMeta; // Y.Map met documentgegevens: { title }

let pool;
let secretKey; // tijdelijke sessie-identiteit
let pubkey;
let snapshotSecretKey; // gedeelde identiteit voor de back-up
let snapshotPubkey;

let topics = []; // [vorig uur, dit uur, volgend uur]
let currentTopic;
let presenceSub;
let signalSub;
let topicTimer;
let presenceTimer;
let replyTimer;
const seenEvents = new Set();

/** pubkey -> { pc, dc, connected, initiator } */
const peers = new Map();


// DOM
const editorEl = document.getElementById('editor');
const markdownEl = document.getElementById('markdownEditor');
const viewToggle = document.getElementById('viewToggle');
const cursorsEl = document.getElementById('remoteCursors');
const docTitleEl = document.getElementById('docTitle');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const peersAvatars = document.getElementById('peersAvatars');
const openBtn = document.getElementById('openBtn');
const downloadBtn = document.getElementById('downloadBtn');
const filesBtn = document.getElementById('filesBtn');
const toastEl = document.getElementById('toast');

// ----------------------------------------------------------------------------
// Utilities
// ----------------------------------------------------------------------------

const nowS = () => Math.floor(Date.now() / 1000);
const short = (pk) => pk.slice(0, 8);
const sanitize = (html) => DOMPurify.sanitize(html, SANITIZE_CONFIG);
const tagValue = (event, name) => event.tags.find((t) => t[0] === name)?.[1];

// Het document dat in dit tabblad open is. De # wordt na het laden uit de
// adresbalk gehaald, dus dit (en "Mijn documenten") onthoudt wat er open was.
const CURRENT_STORAGE_KEY = 'docs-p2p-current';

function setCurrentId(id) {
  try {
    sessionStorage.setItem(CURRENT_STORAGE_KEY, id);
    return true;
  } catch {
    return false;
  }
}

function getCurrentId() {
  try {
    return sessionStorage.getItem(CURRENT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function removeHash() {
  history.replaceState(null, '', window.location.pathname + window.location.search);
}

async function switchTo(id) {
  await flushPod();
  if (!setCurrentId(id)) {
    window.location.hash = id; // geen opslag: dan toch via de # (hashchange -> reload)
    return;
  }
  removeHash();
  window.location.reload();
}

/** Uit de link (#), anders wat in dit tabblad open was, anders het laatst geopende, anders nieuw. */
function getRoomId() {
  const id = window.location.hash.slice(1);
  if (room.isValidRoomId(id)) return id;
  if (!id) {
    const known = [getCurrentId(), loadFiles()[0]?.id].find((k) => room.isValidRoomId(k));
    if (known) return known;
  }
  const fresh = room.newRoomId();
  history.replaceState(null, '', `#${fresh}`);
  if (id) setTimeout(() => showToast('Deze link was te kort om veilig te zijn: er is een nieuw document gemaakt.', 6000), 0);
  return fresh;
}

let toastTimer;
function showToast(message, duration = 3000) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), duration);
}

const PEER_COLORS = ['#e91e63', '#9c27b0', '#3f51b5', '#009688', '#ff5722', '#795548'];

function colorIndex(pk) {
  let h = 0;
  for (let i = 0; i < 8; i++) h = (h * 31 + pk.charCodeAt(i)) >>> 0;
  return h % PEER_COLORS.length;
}

/** Vaste kleur per peer, zodat avatar en cursor bij elkaar passen. Een peer krijgt nooit jouw kleur. */
function colorFor(pk) {
  let i = colorIndex(pk);
  if (pk !== pubkey && i === colorIndex(pubkey)) i = (i + 1) % PEER_COLORS.length;
  return PEER_COLORS[i];
}

// ----------------------------------------------------------------------------
// Namen
//
// Alleen over de DataChannels naar wie er nu is (zoals Yjs-awareness), niet in
// het document en dus ook niet in de back-up op Nostr. Je eigen naam staat in
// localStorage van deze browser.
// ----------------------------------------------------------------------------

const NAME_STORAGE_KEY = 'docs-p2p-name';
const NAME_MAX_LENGTH = 30;

/** pubkey -> naam */
const remoteNames = new Map();
let myName = loadName();

function cleanName(s) {
  return typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX_LENGTH) : '';
}

function loadName() {
  try {
    return cleanName(localStorage.getItem(NAME_STORAGE_KEY) || '');
  } catch {
    return '';
  }
}

function saveName(name) {
  try {
    if (name) localStorage.setItem(NAME_STORAGE_KEY, name);
    else localStorage.removeItem(NAME_STORAGE_KEY);
  } catch {
    /* privévenster e.d.: dan alleen voor deze sessie */
  }
}

function nameOf(pk) {
  return pk === pubkey ? myName : remoteNames.get(pk) || '';
}

function initialsOf(pk) {
  const name = nameOf(pk);
  if (!name) return pk.slice(0, 2).toUpperCase();
  const words = name.split(/\s+/).map((w) => [...w]); // [...w]: emoji niet doorknippen
  const letters = words.length > 1 ? [words[0][0], words[words.length - 1][0]] : words[0].slice(0, 2);
  return letters.join('').toUpperCase();
}

function profileMessage() {
  return JSON.stringify({ type: 'profile', name: myName });
}

function sendToAllText(message) {
  peers.forEach((peer) => {
    if (peer.dc?.readyState !== 'open') return;
    try {
      peer.dc.send(message);
    } catch {
      /* verbinding valt net weg */
    }
  });
}

function editMyName() {
  const input = window.prompt('Je naam (alleen zichtbaar voor wie nu meedoet, niet opgeslagen in het document):', myName);
  if (input === null) return;
  myName = cleanName(input);
  saveName(myName);
  sendToAllText(profileMessage());
  updateStatus();
  scheduleCursorDraw();
}

function makeAvatar(pk, isSelf) {
  const avatar = document.createElement(isSelf ? 'button' : 'div');
  avatar.className = isSelf ? 'peer-avatar self' : 'peer-avatar';
  avatar.style.background = colorFor(pk);
  avatar.textContent = initialsOf(pk);
  const name = nameOf(pk);
  if (isSelf) {
    avatar.type = 'button';
    avatar.title = name ? `Jij (${name}): naam en pod` : 'Jij: naam en pod';
    avatar.setAttribute('aria-haspopup', 'menu');
    avatar.addEventListener('click', () =>
      showMenu(avatar, [[name ? '✎ Naam wijzigen' : '✎ Naam instellen', editMyName], ...podMenuItems()]),
    );
  } else {
    avatar.title = name || `Peer ${pk.slice(0, 2).toUpperCase()}`;
  }
  return avatar;
}

function connectedPeers() {
  return [...peers.entries()].filter(([, p]) => p.connected).map(([pk]) => pk);
}

function updateStatus() {
  const connected = connectedPeers();
  if (connected.length === 0) {
    statusDot.className = 'status-dot';
    statusText.textContent = 'Alleen jij';
  } else {
    statusDot.className = 'status-dot connected';
    statusText.textContent = `${connected.length + 1} gebruikers`;
  }

  peersAvatars.replaceChildren();
  if (!pubkey) return;
  peersAvatars.appendChild(makeAvatar(pubkey, true));
  connected.forEach((pk) => peersAvatars.appendChild(makeAvatar(pk, false)));
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ----------------------------------------------------------------------------
// Editor <-> Yjs
//
// De editor is (nog) een contenteditable waarvan de HTML als tekst in een
// Y.Text staat. Lokale wijzigingen worden als minimale diff doorgegeven (niet
// meer "alles wissen + alles invoegen"), zodat gelijktijdige bewerkingen op
// verschillende plekken netjes samengaan.
// ----------------------------------------------------------------------------

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function applyTextDiff(oldStr, newStr) {
  if (oldStr === newStr) return;
  const minLen = Math.min(oldStr.length, newStr.length);
  let start = 0;
  while (start < minLen && oldStr.charCodeAt(start) === newStr.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(oldStr.charCodeAt(start - 1))) start--; // niet midden in een emoji knippen

  let endOld = oldStr.length;
  let endNew = newStr.length;
  while (endOld > start && endNew > start && oldStr.charCodeAt(endOld - 1) === newStr.charCodeAt(endNew - 1)) {
    endOld--;
    endNew--;
  }
  if (endOld < oldStr.length && isHighSurrogate(oldStr.charCodeAt(endOld - 1))) {
    endOld++;
    endNew++;
  }

  doc.transact(() => {
    if (endOld > start) yText.delete(start, endOld - start);
    if (endNew > start) yText.insert(start, newStr.slice(start, endNew));
  }, 'local');
}

function syncEditorToYjs() {
  applyTextDiff(yText.toString(), sanitize(editorEl.innerHTML));
}

/** Cursorpositie als tekst-offset binnen de hele editor. */
function getCaretOffset() {
  const sel = window.getSelection();
  if (!sel.rangeCount || !editorEl.contains(sel.anchorNode)) return null;
  const range = sel.getRangeAt(0);
  const pre = document.createRange();
  pre.selectNodeContents(editorEl);
  pre.setEnd(range.startContainer, range.startOffset);
  return pre.toString().length;
}

function setCaretOffset(offset) {
  const sel = window.getSelection();
  const range = document.createRange();
  const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  let node;
  while ((node = walker.nextNode())) {
    if (remaining <= node.length) {
      range.setStart(node, remaining);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    remaining -= node.length;
  }
  range.selectNodeContents(editorEl);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

/**
 * Hoe verschuift een tekst-offset door de wijziging van oldText naar newText?
 * Zelfde prefix/suffix-vergelijking als applyTextDiff: een positie vóór de
 * wijziging blijft staan, een positie erachter schuift mee.
 * Met `after = true` gaat een positie óp of in de wijziging naar het einde
 * ervan: voor de cursor van wie de wijziging zelf maakte, die staat achter
 * zijn nieuwe tekst.
 */
function offsetMapper(oldText, newText) {
  const min = Math.min(oldText.length, newText.length);
  let start = 0;
  while (start < min && oldText.charCodeAt(start) === newText.charCodeAt(start)) start++;
  let suffix = 0;
  while (suffix < min - start && oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)) suffix++;
  const oldEnd = oldText.length - suffix;
  const delta = newText.length - oldText.length;
  return (offset, after = false) => {
    if (after && offset >= start && offset <= oldEnd) return newText.length - suffix;
    if (offset <= start) return offset;
    if (offset >= oldEnd) return offset + delta;
    return newText.length - suffix; // binnen het gewijzigde stuk: naar het einde ervan
  };
}

/** Tekst van de editor zoals bij de vorige render/invoer, voor offsetMapper. */
let lastEditorText = '';

/** `author`: de peer van wie de wijziging komt; diens cursor gaat achter de nieuwe tekst. */
function shiftRemoteCursors(map, author = null) {
  remoteCursors.forEach((offset, pk) => remoteCursors.set(pk, map(offset, pk === author)));
  scheduleCursorDraw();
}

function renderFromYjs(origin = null) {
  const html = sanitize(yText.toString());
  if (editorEl.innerHTML === html) return;
  const caret = document.activeElement === editorEl ? getCaretOffset() : null;
  const oldText = editorEl.textContent;
  editorEl.innerHTML = html;
  lastEditorText = editorEl.textContent;
  const map = offsetMapper(oldText, lastEditorText);
  if (caret !== null) setCaretOffset(map(caret)); // eigen cursor schuift mee met tekst ervóór
  shiftRemoteCursors(map, origin);
}

// ----------------------------------------------------------------------------
// Cursors van peers
//
// Positie = tekst-offset in de opgemaakte editor (zelfde maat als
// getCaretOffset). Gaat als JSON-tekstbericht over het DataChannel, naast de
// binaire Yjs-updates. In de Markdown-weergave sturen we geen cursor (andere
// tekst, dus andere offsets) en tonen we die van anderen ook niet.
// ----------------------------------------------------------------------------

/** pubkey -> tekst-offset */
const remoteCursors = new Map();
let lastSentCursor = null;
let cursorSendTimer = null;
let cursorDrawFrame = null;

function localCursor() {
  if (markdownMode || document.activeElement !== editorEl) return null;
  return getCaretOffset();
}

function cursorMessage() {
  return JSON.stringify({ type: 'cursor', offset: localCursor() });
}

function scheduleCursorSend() {
  if (cursorSendTimer) return;
  cursorSendTimer = setTimeout(() => {
    cursorSendTimer = null;
    const offset = localCursor();
    if (offset === lastSentCursor) return;
    lastSentCursor = offset;
    sendToAllText(cursorMessage());
  }, 50);
}

function handleTextMessage(remote, data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (msg?.type === 'cursor') {
    if (Number.isInteger(msg.offset) && msg.offset >= 0) remoteCursors.set(remote, msg.offset);
    else remoteCursors.delete(remote);
    scheduleCursorDraw();
  } else if (msg?.type === 'profile') {
    const name = cleanName(msg.name);
    if (name) remoteNames.set(remote, name);
    else remoteNames.delete(remote);
    updateStatus();
    scheduleCursorDraw();
  }
}

/** Schermrechthoek van de positie op `offset` tekens in de editor. */
function caretRectAt(offset) {
  const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  let node;
  let last = null;
  while ((node = walker.nextNode())) {
    last = node;
    if (remaining <= node.length) break;
    remaining -= node.length;
  }
  if (!last) return null;
  if (!node) remaining = last.length; // voorbij het einde: aan het einde zetten
  const range = document.createRange();
  range.setStart(last, Math.min(remaining, last.length));
  range.collapse(true);
  const rect = range.getClientRects()[0];
  if (rect && rect.height) return rect;
  // Lege regel e.d.: val terug op het omringende element.
  const box = last.parentElement.getBoundingClientRect();
  return { left: box.left, top: box.top, height: parseFloat(getComputedStyle(last.parentElement).lineHeight) || 20 };
}

function scheduleCursorDraw() {
  if (cursorDrawFrame) return;
  cursorDrawFrame = requestAnimationFrame(() => {
    cursorDrawFrame = null;
    drawCursors();
  });
}

function drawCursors() {
  cursorsEl.replaceChildren();
  if (markdownMode) return;
  const base = cursorsEl.getBoundingClientRect();
  const view = editorEl.getBoundingClientRect();

  remoteCursors.forEach((offset, pk) => {
    if (!peers.get(pk)?.connected) return;
    const rect = caretRectAt(offset);
    if (!rect || rect.top < view.top || rect.top + rect.height > view.bottom) return; // buiten beeld

    const color = colorFor(pk);
    const cursor = document.createElement('div');
    cursor.className = 'remote-cursor';
    cursor.style.left = `${rect.left - base.left}px`;
    cursor.style.top = `${rect.top - base.top}px`;
    cursor.style.height = `${rect.height}px`;
    cursor.style.background = color;
    if (rect.top - view.top < 16) cursor.classList.add('label-below'); // label niet afknippen

    const label = document.createElement('span');
    label.className = 'remote-cursor-label';
    label.style.background = color;
    label.textContent = nameOf(pk) || initialsOf(pk); // textContent: een naam kan geen HTML injecteren
    cursor.appendChild(label);
    cursorsEl.appendChild(cursor);
  });
}

function setContent(html) {
  applyTextDiff(yText.toString(), sanitize(html || '<p>Leeg document</p>'));
  renderFromYjs();
  if (markdownMode) renderMarkdownView(true);
  (markdownMode ? markdownEl : editorEl).focus();
}

// ----------------------------------------------------------------------------
// Markdown-weergave
//
// Het document blijft HTML in Y.Text. In de Markdown-weergave tonen we
// htmlToMarkdown(...) in een textarea; bij typen gaat markdownToHtml(...) via
// dezelfde minimale diff naar Yjs. Markdown kent minder dan de HTML-editor
// (bijv. geneste lijsten), dus de eerste bewerking hier normaliseert de opmaak.
// ----------------------------------------------------------------------------

let markdownMode = false;

function syncMarkdownToYjs() {
  applyTextDiff(yText.toString(), sanitize(markdownToHtml(markdownEl.value)));
}

/** Textarea bijwerken vanuit Yjs, met behoud van de cursor. */
function renderMarkdownView(force = false) {
  const old = markdownEl.value;
  // Komt wat er staat al overeen met het document? Dan niet aanraken, zodat
  // half getypte Markdown (extra witregels e.d.) niet wordt weggepoetst.
  if (!force && sanitize(markdownToHtml(old)) === yText.toString()) return;
  const md = htmlToMarkdown(yText.toString());
  if (md === old) return;

  let prefix = 0;
  const min = Math.min(old.length, md.length);
  while (prefix < min && old.charCodeAt(prefix) === md.charCodeAt(prefix)) prefix++;
  const shift = md.length - old.length;
  const map = (pos) => (pos <= prefix ? pos : Math.max(prefix, pos + shift));

  const { selectionStart, selectionEnd } = markdownEl;
  const focused = document.activeElement === markdownEl;
  markdownEl.value = md;
  if (focused) markdownEl.setSelectionRange(map(selectionStart), map(selectionEnd));
}

function setMarkdownMode(on) {
  markdownMode = on;
  if (on) {
    markdownEl.value = htmlToMarkdown(yText.toString());
  } else {
    renderFromYjs();
  }
  markdownEl.hidden = !on;
  editorEl.hidden = on;
  viewToggle.classList.toggle('active', on);
  viewToggle.setAttribute('aria-pressed', String(on));
  document.querySelectorAll('.toolbar-btn[data-action]').forEach((btn) => {
    btn.disabled = on;
  });
  (on ? markdownEl : editorEl).focus();
  scheduleCursorSend(); // in Markdown sturen we geen cursor
  scheduleCursorDraw();
}

// ----------------------------------------------------------------------------
// Bestanden openen
// ----------------------------------------------------------------------------

function openFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.html,.htm,.md,.markdown,.txt';
  input.addEventListener('change', handleFileOpen);
  input.click();
}

async function handleFileOpen(event) {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const name = file.name.toLowerCase();
    let html;
    if (name.endsWith('.md') || name.endsWith('.markdown')) html = markdownToHtml(text);
    else if (name.endsWith('.txt')) html = textToHtml(text);
    else html = new DOMParser().parseFromString(text, 'text/html').body.innerHTML;
    setContent(html); // setContent sanitized altijd
    showToast(`Bestand "${file.name}" geopend!`);
  } catch (error) {
    console.error('Error opening file:', error);
    showToast('Fout bij openen van bestand');
  }
}

function markdownInline(s) {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?!\s)(.+?)_(?!\w)/g, '$1<u>$2</u>'); // geen match binnen snake_case
}

function markdownToHtml(markdown) {
  const out = [];
  let para = [];
  let list = null;
  let code = null;

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(markdownInline).join('<br>')}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };

  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (code) {
      if (/^```/.test(line)) {
        out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^```/.test(line)) {
      flushPara();
      closeList();
      code = [];
      continue;
    }

    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
      flushPara();
      closeList();
      out.push(`<h${m[1].length}>${markdownInline(m[2])}</h${m[1].length}>`);
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) {
      flushPara();
      closeList();
      out.push(`<blockquote>${markdownInline(m[1])}</blockquote>`);
      continue;
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const type = ul ? 'ul' : 'ol';
      if (list !== type) {
        closeList();
        out.push(`<${type}>`);
        list = type;
      }
      out.push(`<li>${markdownInline((ul || ol)[1])}</li>`);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }
    closeList();
    para.push(line);
  }
  if (code) out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  flushPara();
  closeList();
  return out.join('');
}

function textToHtml(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
}

// ----------------------------------------------------------------------------
// Opslaan
// ----------------------------------------------------------------------------

function downloadBlob(content, type, filename) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadAsHtml() {
  const content = sanitize(yText.toString()) || '<p>Leeg document</p>';
  const html = `<!DOCTYPE html>
<html lang="nl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Document ${shortId}</title>
  <style>
    body { font-family: -apple-system, sans-serif; max-width: 800px; margin: 2em auto; padding: 1em; line-height: 1.6; }
    h1, h2, h3 { margin-top: 1.5em; margin-bottom: 0.5em; }
    blockquote { margin: 1em 0; padding-left: 1em; border-left: 3px solid #ddd; color: #666; }
    pre { background: #f5f5f5; padding: 1em; border-radius: 4px; overflow-x: auto; }
  </style>
</head>
<body>
${content}
</body>
</html>`;
  downloadBlob(html, 'text/html', `document-${shortId}.html`);
  showToast('Document gedownload als HTML!');
}

const INLINE_TAGS = new Set(['strong', 'b', 'em', 'i', 'u', 'code', 'span', 'br']);

function inlineToMarkdown(node) {
  return [...node.childNodes]
    .map((n) => {
      if (n.nodeType === Node.TEXT_NODE) return n.textContent;
      if (n.nodeType !== Node.ELEMENT_NODE) return '';
      const inner = inlineToMarkdown(n);
      switch (n.tagName.toLowerCase()) {
        case 'strong':
        case 'b':
          return inner.trim() ? `**${inner}**` : inner;
        case 'em':
        case 'i':
          return inner.trim() ? `*${inner}*` : inner;
        case 'u':
          return inner.trim() ? `_${inner}_` : inner;
        case 'code':
          return `\`${inner}\``;
        case 'br':
          return '\n';
        default:
          return inner;
      }
    })
    .join('');
}

function htmlToMarkdown(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = sanitize(html);
  const blocks = [];
  let pending = '';
  const flush = () => {
    if (pending.trim()) blocks.push(pending.trim());
    pending = '';
  };

  const walk = (parent) => {
    for (const n of parent.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        pending += n.textContent;
        continue;
      }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = n.tagName.toLowerCase();
      if (INLINE_TAGS.has(tag)) {
        pending += inlineToMarkdown({ childNodes: [n] });
        continue;
      }
      flush();
      switch (tag) {
        case 'h1':
        case 'h2':
        case 'h3':
          blocks.push(`${'#'.repeat(Number(tag[1]))} ${inlineToMarkdown(n).trim()}`);
          break;
        case 'blockquote':
          blocks.push(inlineToMarkdown(n).trim().split('\n').map((l) => `> ${l}`).join('\n'));
          break;
        case 'pre':
          blocks.push(`\`\`\`\n${n.textContent.replace(/\n$/, '')}\n\`\`\``);
          break;
        case 'ul':
        case 'ol': {
          let i = 1;
          const items = [...n.children]
            .filter((c) => c.tagName === 'LI')
            .map((li) => `${tag === 'ol' ? `${i++}.` : '-'} ${inlineToMarkdown(li).trim()}`);
          if (items.length) blocks.push(items.join('\n'));
          break;
        }
        default: // p, div, li buiten een lijst
          if (n.querySelector('h1,h2,h3,ul,ol,blockquote,pre,p,div')) walk(n);
          else pending = inlineToMarkdown(n);
          flush();
      }
    }
  };
  walk(tpl.content);
  flush();
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

function downloadAsMarkdown() {
  downloadBlob(htmlToMarkdown(yText.toString()), 'text/markdown', `document-${shortId}.md`);
  showToast('Document gedownload als Markdown!');
}

// ----------------------------------------------------------------------------
// Mijn documenten
//
// Lijst in localStorage van de documenten die in deze browser geopend zijn:
// [{ id, title, titleAt, openedAt }], nieuwste eerst. `id` is het #-deel van de link en
// dus het geheim: wie deze lijst kan lezen, kan al die documenten openen.
// ----------------------------------------------------------------------------

const FILES_STORAGE_KEY = 'docs-p2p-files';
// Verwijderd uit de lijst: { sha256(id): tijdstip }. Een hash, zodat het geheim
// zelf echt weg is, maar het document niet via de pod terugkomt.
const REMOVED_STORAGE_KEY = 'docs-p2p-removed';
const TITLE_MAX_LENGTH = 60;
let titleTimer = null;
let titleCommitTimer = null;

function loadFiles() {
  try {
    return pod.normalizeFiles(JSON.parse(localStorage.getItem(FILES_STORAGE_KEY) || '[]'));
  } catch {
    return [];
  }
}

function loadRemoved() {
  try {
    return pod.normalizeRemoved(JSON.parse(localStorage.getItem(REMOVED_STORAGE_KEY) || '{}'));
  } catch {
    return {};
  }
}

function saveRemoved(removed) {
  try {
    localStorage.setItem(REMOVED_STORAGE_KEY, JSON.stringify(removed));
  } catch {
    /* zie saveFiles */
  }
}

function saveFiles(list) {
  try {
    localStorage.setItem(FILES_STORAGE_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false; // privévenster e.d.: dan geen lijst
  }
}

function cleanTitle(s) {
  if (typeof s !== 'string') return '';
  return [...s.replace(/[\u0000-\u001f\u007f]/g, '').trim()].slice(0, TITLE_MAX_LENGTH).join('');
}

/** De zelf ingevulde titel. Staat in het Yjs-document, dus gedeeld met iedereen met de link. */
function customTitle() {
  return cleanTitle(yMeta.get('title'));
}

function documentTitle() {
  return customTitle() || autoTitle();
}

function commitTitle() {
  clearTimeout(titleCommitTimer);
  const title = cleanTitle(docTitleEl.value);
  if (title === customTitle()) return;
  doc.transact(() => {
    if (title) yMeta.set('title', title);
    else yMeta.delete('title');
  }, 'local');
}

/** Titelveld bijwerken, maar niet terwijl iemand erin typt. */
function renderTitle() {
  docTitleEl.placeholder = autoTitle();
  if (document.activeElement !== docTitleEl) docTitleEl.value = customTitle();
}

/** Zonder eigen titel: de eerste regel met tekst. */
function autoTitle() {
  const first = htmlToMarkdown(yText.toString())
    .split('\n')
    .map((line) => line.replace(/^(#{1,3}|>|-|\d+\.|```)(\s+|$)/, '').replace(/[*`]/g, '').trim())
    .find(Boolean);
  return first ? [...first].slice(0, TITLE_MAX_LENGTH).join('') : `Naamloos (${shortId})`;
}

function rememberFile() {
  const list = loadFiles();
  const known = list.find((f) => f.id === roomId);
  const now = Date.now();
  const hasContent = !isEmptyDocument();
  const title = hasContent || !known ? documentTitle() : known.title;
  // Een nog leeg document mag de echte titel uit de pod niet overschrijven: titleAt 0.
  const titleAt = known?.title === title ? known.titleAt : hasContent ? now : 0;
  const ok = saveFiles([{ id: roomId, title, titleAt, openedAt: now }, ...list.filter((f) => f.id !== roomId)]);
  schedulePodSync();
  return ok;
}

function isEmptyDocument() {
  return yText.length === 0 && !customTitle();
}

/** Na een wijziging de titel bijwerken. Een verwijderd document komt hierdoor niet terug. */
function scheduleTitleUpdate() {
  clearTimeout(titleTimer);
  titleTimer = setTimeout(() => {
    renderTitle();
    const list = loadFiles();
    const file = list.find((f) => f.id === roomId);
    if (!file) return;
    const title = documentTitle();
    if (file.title === title) return;
    file.title = title;
    file.titleAt = isEmptyDocument() ? 0 : Date.now();
    saveFiles(list);
    schedulePodSync();
  }, 500);
}

function showFilesMenu() {
  const files = loadFiles();
  const items = files.map((f) => [
    f.title || 'Naamloos',
    () => {
      if (f.id !== roomId) switchTo(f.id);
    },
    { current: f.id === roomId, onShare: () => copyLink(f.id), onRemove: () => forgetFile(f) },
  ]);
  if (!files.some((f) => f.id === roomId)) items.push(['Dit document aan de lijst toevoegen', rememberFile]);
  items.push(['+ Nieuw document', newDocument]);
  showMenu(filesBtn, items);
}

function newDocument() {
  switchTo(room.newRoomId());
}

async function forgetFile(file) {
  if (!window.confirm(`"${file.title || 'Naamloos'}" uit "Mijn documenten" verwijderen?\n\nHet document zelf blijft bestaan, maar zonder de link kun je het niet meer terugvinden. Kopieer die zo nodig eerst met 🔗.`)) return;
  const hash = await room.sha256Hex(file.id);
  saveRemoved({ ...loadRemoved(), [hash]: Date.now() });
  saveFiles(loadFiles().filter((f) => f.id !== file.id));
  schedulePodSync();
  showFilesMenu(); // lijst opnieuw tonen
}

// ----------------------------------------------------------------------------
// Solid-pod (zie pod.js)
//
// Eenmaal gekoppeld synchroniseren we "Mijn documenten" en de documenten zelf
// automatisch. Altijd: lezen, samenvoegen, en alleen schrijven als er iets
// nieuws is. Documenten zijn Yjs-states, dus samenvoegen gaat zonder verlies.
// ----------------------------------------------------------------------------

const POD_SYNC_DELAY_MS = 10_000;
const POD_RETRY_DELAY_MS = 60_000;
const POD_FLUSH_WAIT_MS = 3_000;

/** off | busy | login (opnieuw inloggen) | locked (wachtwoord nodig) | ready */
let podState = pod.isLinked() || podRedirect ? 'busy' : 'off';
let podTimer = null;
let podSyncing = null;
let podErrorShown = false;

function podMenuItems() {
  const unlink = ['☁ Pod ontkoppelen', unlinkPod];
  switch (podState) {
    case 'busy':
      return [['☁ Pod: bezig met verbinden...', () => {}], unlink];
    case 'login':
      return [['☁ Opnieuw inloggen bij pod', loginToPod], unlink];
    case 'locked':
      return [['☁ Pod ontgrendelen', () => unlockPod(true)], unlink];
    case 'ready':
      return [['☁ Pod gekoppeld ✓ (nu synchroniseren)', () => syncAllToPod()], unlink];
    default:
      return [['☁ Solid-pod koppelen', loginToPod]];
  }
}

async function loginToPod() {
  showToast('Naar solidcommunity.net...', 10_000);
  try {
    await pod.login();
  } catch (e) {
    console.warn('[Pod] inloggen mislukt', e);
    showToast('Kan de pod-aanbieder niet bereiken', 4000);
  }
}

async function unlinkPod() {
  if (!window.confirm('De pod op dit apparaat ontkoppelen?\n\nDe versleutelde bestanden in je pod en de documenten op dit apparaat blijven staan.')) return;
  podState = 'off';
  clearTimeout(podTimer);
  podTimer = null;
  await pod.unlink();
  showToast('Pod ontkoppeld');
}

async function startPod() {
  if (podState === 'off') return;
  try {
    await pod.start(podRedirect);
  } catch (e) {
    console.warn('[Pod] verbinden mislukt', e);
    if (podState === 'off') return; // intussen ontkoppeld
    podState = pod.isLinked() ? 'login' : 'off';
    if (podRedirect) showToast('Koppelen met je pod is niet gelukt', 4000);
    return;
  }
  await unlockPod(Boolean(podRedirect));
}

/** `ask`: alleen na een actie van de gebruiker om het wachtwoord vragen. */
async function unlockPod(ask) {
  if (podState === 'off') return;
  podState = 'busy';
  let unlocked = false;
  try {
    unlocked = await pod.unlock(ask ? askPodPassword : null);
  } catch (e) {
    console.warn('[Pod] ontgrendelen mislukt', e);
    if (podState === 'off') return;
    podState = e instanceof pod.LoginError ? 'login' : 'locked';
    showToast('Kan je pod niet lezen', 4000);
    return;
  }
  if (podState === 'off') return;
  podState = unlocked ? 'ready' : 'locked';
  if (!unlocked) return;
  if (ask) await syncAllToPod();
  else await syncPod();
}

function askPodPassword({ isNew, error = '' }) {
  const el = (id) => document.getElementById(id);
  const dialog = el('podDialog');
  const first = el('podPassword');
  const second = el('podPassword2');
  const errorEl = el('podDialogError');

  el('podDialogTitle').textContent = isNew ? 'Kies een wachtwoord voor je pod' : 'Wachtwoord van je pod-documenten';
  el('podDialogText').textContent = isNew
    ? 'Hiermee versleutelen we "Mijn documenten", zodat je pod-aanbieder niet kan meelezen. Kies een ander wachtwoord dan dat van je pod. Kwijt is kwijt: wij kunnen het niet herstellen.'
    : 'Het wachtwoord dat je koos toen je de pod voor het eerst aan Docs P2P koppelde. Niet het wachtwoord van je pod zelf.';
  first.autocomplete = isNew ? 'new-password' : 'current-password';
  first.value = second.value = '';
  second.hidden = !isNew;
  errorEl.textContent = error;

  return new Promise((resolve) => {
    let result = null;
    const events = new AbortController();
    const on = (target, type, fn) => target.addEventListener(type, fn, { signal: events.signal });
    const submit = () => {
      if (isNew && first.value.length < 12) errorEl.textContent = 'Gebruik minstens 12 tekens.';
      else if (isNew && first.value !== second.value) errorEl.textContent = 'De wachtwoorden zijn niet gelijk.';
      else if (first.value) {
        result = first.value;
        dialog.close();
      }
    };
    on(el('podDialogOk'), 'click', submit);
    on(el('podDialogCancel'), 'click', () => dialog.close());
    on(dialog, 'keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
        e.preventDefault();
        submit();
      }
    });
    on(dialog, 'close', () => {
      events.abort();
      first.value = second.value = '';
      resolve(result); // Escape of Annuleren: null
    });
    dialog.showModal();
    first.focus();
  });
}

function schedulePodSync(delay = POD_SYNC_DELAY_MS) {
  if (podState !== 'ready' || podTimer) return;
  podTimer = setTimeout(syncPod, delay);
}

/** Lijst en huidig document. Een aanroep tijdens een lopende sync komt erachteraan. */
function syncPod() {
  clearTimeout(podTimer);
  podTimer = null;
  const run = (podSyncing || Promise.resolve()).then(async () => {
    if (podState !== 'ready') return false;
    try {
      await syncIndexWithPod();
      if (loadFiles().some((f) => f.id === roomId)) await syncDocWithPod(doc, keys);
      podErrorShown = false;
      return true;
    } catch (e) {
      handlePodError(e);
      return false;
    }
  });
  podSyncing = run;
  run.then(() => {
    if (podSyncing === run) podSyncing = null;
  });
  return run;
}

function handlePodError(e) {
  console.warn('[Pod] synchroniseren mislukt', e);
  if (podState !== 'ready') return;
  if (!podErrorShown) showToast('Synchroniseren met je pod is niet gelukt. Je wijzigingen staan wel op dit apparaat.', 5000);
  podErrorShown = true;
  if (e instanceof pod.LoginError) podState = 'login';
  else schedulePodSync(POD_RETRY_DELAY_MS);
}

/** Vóór het herladen: nog niet verstuurde wijzigingen naar de pod, maar niet te lang wachten. */
async function flushPod() {
  if (!podTimer && !podSyncing) return;
  const work = podTimer ? syncPod() : podSyncing;
  await Promise.race([work, new Promise((resolve) => setTimeout(resolve, POD_FLUSH_WAIT_MS))]);
}

const fileHashes = new Map();

async function syncIndexWithPod() {
  await pod.withLock('docs-p2p-pod-index', () =>
    pod.retryOnConflict(async () => {
      const { value, file } = await pod.readIndex();
      const remote = { files: pod.normalizeFiles(value?.files), removed: pod.normalizeRemoved(value?.removed) };
      for (const { id } of [...loadFiles(), ...remote.files]) {
        if (!fileHashes.has(id)) fileHashes.set(id, await room.sha256Hex(id));
      }

      // Vanaf hier geen await tot de lijst is opgeslagen: anders raakt een wijziging kwijt.
      const local = { files: loadFiles(), removed: loadRemoved() };
      const merged = pod.mergeIndex(local, remote, (id) => fileHashes.get(id));
      saveFiles(merged.files);
      saveRemoved(merged.removed);

      // Een leeg nieuw document hoeft niet naar de pod.
      const inPod = new Set(remote.files.map((f) => f.id));
      const next = {
        files: merged.files.filter((f) => f.id !== roomId || inPod.has(f.id) || !isEmptyDocument()),
        removed: merged.removed,
      };
      if (file && JSON.stringify(next) === JSON.stringify(remote)) return;
      await pod.writeIndex(next, file);
    }),
  );
}

async function syncDocWithPod(target, k) {
  const path = `docs/${k.podFile}.txt`;
  const aad = `pod-doc|${k.podFile}`;
  await pod.withLock(`docs-p2p-pod-${k.podFile}`, () =>
    pod.retryOnConflict(async () => {
      const current = await pod.get(path);
      if (current) {
        const update = await room.openSnapshot(k.podKey, current.text, aad);
        const remote = new Y.Doc();
        Y.applyUpdate(remote, update);
        Y.applyUpdate(target, update, 'pod');
        const same = Y.equalSnapshots(Y.snapshot(remote), Y.snapshot(target));
        remote.destroy();
        if (same) return;
      } else if (Y.decodeStateVector(Y.encodeStateVector(target)).size === 0) {
        return; // nog helemaal leeg
      }
      await pod.put(path, await room.sealSnapshot(k.podKey, Y.encodeStateAsUpdate(target), aad), current);
    }),
  );
}

/** Na het koppelen: ook alle andere documenten uit de lijst. */
async function syncAllToPod() {
  showToast('Synchroniseren met je pod...', 30_000);
  if (!(await syncPod())) return;
  try {
    for (const file of loadFiles()) {
      if (file.id === roomId) continue;
      if (podState !== 'ready') return;
      const k = await room.deriveRoom(file.id);
      const other = new Y.Doc();
      const persistence = new IndexeddbPersistence(`docs-p2p-${k.snapshotTag}`, other);
      try {
        await waitForLocal(persistence);
        await syncDocWithPod(other, k);
      } finally {
        await persistence.destroy();
        other.destroy();
      }
    }
    showToast('Alles staat versleuteld in je pod');
  } catch (e) {
    handlePodError(e);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && podTimer) syncPod();
});

/** items: [label, actie, opties?]. Opties: current (markeren), onShare en onRemove (icoontjes erachter). */
function showMenu(anchor, items) {
  document.querySelector('.menu')?.remove();
  const rect = anchor.getBoundingClientRect();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.style.top = `${rect.bottom + 5}px`;
  menu.style.left = `${rect.left}px`;

  const close = () => {
    menu.remove();
    document.removeEventListener('click', onOutside);
  };
  const onOutside = (e) => {
    if (!menu.contains(e.target)) close();
  };

  for (const [label, action, { current, onShare, onRemove } = {}] of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      action();
      close();
    });
    btn.title = label;
    if (current) btn.setAttribute('aria-current', 'true');
    if (!onShare && !onRemove) {
      menu.appendChild(btn);
      continue;
    }

    const row = document.createElement('div');
    row.className = current ? 'menu-row current' : 'menu-row';
    const addIcon = (icon, className, title, onClick) => {
      const iconBtn = document.createElement('button');
      iconBtn.type = 'button';
      iconBtn.className = `menu-icon ${className}`;
      iconBtn.textContent = icon;
      iconBtn.title = title;
      iconBtn.setAttribute('aria-label', title);
      iconBtn.addEventListener('click', onClick);
      row.appendChild(iconBtn);
    };
    row.appendChild(btn);
    if (onShare) addIcon('🔗', 'menu-share', `Link delen: ${label}`, onShare); // menu blijft open
    if (onRemove) {
      addIcon('✕', 'menu-remove', `Verwijderen: ${label}`, () => {
        close();
        onRemove();
      });
    }
    menu.appendChild(row);
  }

  document.body.appendChild(menu);
  menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`;
  setTimeout(() => document.addEventListener('click', onOutside), 0);
}

// ----------------------------------------------------------------------------
// Toolbar & events
// ----------------------------------------------------------------------------

function execCommand(command, value = null) {
  document.execCommand(command, false, value);
  editorEl.focus();
  syncEditorToYjs();
}

const TOOLBAR_ACTIONS = {
  bold: () => execCommand('bold'),
  italic: () => execCommand('italic'),
  underline: () => execCommand('underline'),
  h1: () => execCommand('formatBlock', 'h1'),
  h2: () => execCommand('formatBlock', 'h2'),
  h3: () => execCommand('formatBlock', 'h3'),
  ul: () => execCommand('insertUnorderedList'),
  ol: () => execCommand('insertOrderedList'),
  quote: () => execCommand('formatBlock', 'blockquote'),
  code: () => execCommand('formatBlock', 'pre'),
};

document.querySelectorAll('.toolbar-btn').forEach((btn) => {
  btn.addEventListener('click', () => TOOLBAR_ACTIONS[btn.dataset.action]?.());
});

async function copyLink(id) {
  try {
    await navigator.clipboard.writeText(`${window.location.href.split('#')[0]}#${id}`);
    showToast('Link gekopieerd! Iedereen met deze link kan het document lezen en bewerken.', 4000);
  } catch {
    showToast('Kon link niet kopiëren');
  }
}

docTitleEl.addEventListener('input', () => {
  clearTimeout(titleCommitTimer);
  titleCommitTimer = setTimeout(commitTitle, 400);
});
docTitleEl.addEventListener('blur', () => {
  commitTitle();
  renderTitle();
});
docTitleEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') docTitleEl.blur();
});

filesBtn.addEventListener('click', showFilesMenu);
openBtn.addEventListener('click', openFile);
downloadBtn.addEventListener('click', () =>
  showMenu(downloadBtn, [
    ['📄 HTML bestand', downloadAsHtml],
    ['📝 Markdown bestand', downloadAsMarkdown],
    ['🔐 Op Nostr (versleuteld)', saveToNostr],
  ]),
);

editorEl.addEventListener('input', () => {
  syncEditorToYjs();
  // Eigen invoer: cursors van anderen achter de wijziging schuiven mee.
  const text = editorEl.textContent;
  shiftRemoteCursors(offsetMapper(lastEditorText, text));
  lastEditorText = text;
});
markdownEl.addEventListener('input', syncMarkdownToYjs);
document.addEventListener('selectionchange', scheduleCursorSend);
editorEl.addEventListener('blur', scheduleCursorSend);
editorEl.addEventListener('scroll', scheduleCursorDraw);
window.addEventListener('resize', scheduleCursorDraw);
viewToggle.addEventListener('click', () => setMarkdownMode(!markdownMode));

editorEl.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const action = { b: 'bold', i: 'italic', u: 'underline' }[e.key.toLowerCase()];
  if (action) {
    e.preventDefault();
    TOOLBAR_ACTIONS[action]();
  }
});

window.addEventListener('hashchange', () => window.location.reload());

// ----------------------------------------------------------------------------
// Nostr: presence (versleuteld, ephemeral)
//
// Tag  : HKDF(roomId, "topic/<uur>"), dus niet terug te rekenen naar de URL.
// Inhoud: AES-GCM(signal-key), met de afzender-pubkey en de tag als AAD.
// Wie de URL niet heeft, kan het bericht niet lezen en ook geen geldig
// bericht maken.
// ----------------------------------------------------------------------------

async function refreshTopics() {
  const epoch = Math.floor(Date.now() / TOPIC_EPOCH_MS);
  topics = await Promise.all([epoch - 1, epoch, epoch + 1].map((e) => keys.topicFor(e)));
  currentTopic = topics[1];

  presenceSub?.close();
  signalSub?.close();
  const since = nowS() - MAX_EVENT_AGE_S;

  presenceSub = pool.subscribeMany(NOSTR_RELAYS, { kinds: [KIND_PRESENCE], '#t': topics, since }, {
    onevent: (event) => handlePresence(event).catch((e) => console.warn('[Nostr] presence', e)),
  });
  signalSub = pool.subscribeMany(NOSTR_RELAYS, { kinds: [KIND_SIGNAL], '#p': [pubkey], '#t': topics, since }, {
    onevent: (event) => handleSignal(event).catch((e) => console.warn('[P2P] signal', e)),
  });

  clearTimeout(topicTimer);
  topicTimer = setTimeout(refreshTopics, (epoch + 1) * TOPIC_EPOCH_MS - Date.now() + 1000);
}

async function publish(event) {
  const results = await Promise.allSettled(pool.publish(NOSTR_RELAYS, event));
  return results.filter((r) => r.status === 'fulfilled').length;
}

async function announcePresence(type = 'here') {
  if (!currentTopic) return;
  const content = await room.sealJSON(keys.signalKey, { type, ts: Date.now() }, `presence|${pubkey}|${currentTopic}`);
  const event = finalizeEvent(
    { kind: KIND_PRESENCE, created_at: nowS(), tags: [['t', currentTopic]], content },
    secretKey,
  );
  const ok = await publish(event);
  console.log(`[Nostr] presence '${type}' naar ${ok}/${NOSTR_RELAYS.length} relays`);
}

/** Valideert een binnenkomend event: niet van onszelf, recent, onze tag, niet dubbel. */
function acceptEvent(event) {
  if (event.pubkey === pubkey) return null;
  if (seenEvents.has(event.id)) return null;
  seenEvents.add(event.id);
  if (Math.abs(nowS() - event.created_at) > MAX_EVENT_AGE_S) return null;
  const topic = tagValue(event, 't');
  return topics.includes(topic) ? topic : null;
}

async function handlePresence(event) {
  const topic = acceptEvent(event);
  if (!topic) return;

  let msg;
  try {
    msg = await room.openJSON(keys.signalKey, event.content, `presence|${event.pubkey}|${topic}`);
  } catch {
    return; // niet van iemand met deze link
  }

  const remote = event.pubkey;
  if (msg.type === 'leave') {
    closePeer(remote);
    return;
  }

  const existing = peers.get(remote);
  if (existing) return; // al verbonden of bezig

  console.log(`[Nostr] peer gevonden: ${short(remote)}`);
  if (pubkey < remote) {
    // Wij zijn de laagste: wij starten de verbinding.
    await createPeer(remote, true);
  } else if (msg.type === 'join') {
    // De ander moet starten: laat direct weten dat we er zijn, in plaats van
    // te wachten op de volgende periodieke presence.
    clearTimeout(replyTimer);
    replyTimer = setTimeout(() => announcePresence('here'), 250 + Math.random() * 750);
  }
}

// ----------------------------------------------------------------------------
// WebRTC-signaling via Nostr (versleuteld, ephemeral, zonder trickle-ICE)
//
// We wachten tot alle ICE-candidates verzameld zijn en sturen één complete SDP.
// Dat zijn 2 berichten per verbinding in plaats van tientallen.
// De SDP bevat de DTLS-fingerprint. Omdat hij met de room-key versleuteld en
// geauthenticeerd is, kan een relay geen man-in-the-middle doen: de
// DataChannel loopt gegarandeerd naar iemand met de link.
// ----------------------------------------------------------------------------

function waitForIceGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function closePeer(remote) {
  const peer = peers.get(remote);
  if (!peer) return;
  peers.delete(remote);
  remoteCursors.delete(remote);
  remoteNames.delete(remote);
  scheduleCursorDraw();
  try {
    peer.dc?.close();
    peer.pc.close();
  } catch {
    /* al dicht */
  }
  updateStatus();
}

async function createPeer(remote, initiator) {
  closePeer(remote);
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const peer = { pc, dc: null, connected: false, initiator };
  peers.set(remote, peer);

  pc.ondatachannel = (e) => setupDataChannel(remote, peer, e.channel);
  pc.onconnectionstatechange = () => {
    console.log(`[P2P] ${short(remote)}: ${pc.connectionState}`);
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState) && peers.get(remote) === peer) {
      closePeer(remote); // de volgende presence bouwt hem zo nodig opnieuw op
    }
  };

  setTimeout(() => {
    if (peers.get(remote) === peer && !peer.connected) {
      console.log(`[P2P] ${short(remote)}: time-out`);
      closePeer(remote);
    }
  }, PEER_CONNECT_TIMEOUT_MS);

  if (initiator) {
    setupDataChannel(remote, peer, pc.createDataChannel('yjs', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIceGathering(pc);
    if (peers.get(remote) !== peer) return peer;
    await sendSignal(remote, { type: 'offer', sdp: pc.localDescription.sdp });
  }
  return peer;
}

function setupDataChannel(remote, peer, dc) {
  peer.dc = dc;
  dc.binaryType = 'arraybuffer';

  dc.onopen = () => {
    console.log(`[P2P] datachannel open met ${short(remote)}`);
    peer.connected = true;
    updateStatus();
    showToast('P2P verbinding actief!');
    sendToPeer(remote, peer, Y.encodeStateAsUpdate(doc));
    try {
      dc.send(profileMessage());
      dc.send(cursorMessage());
    } catch {
      /* niet erg */
    }
  };

  dc.onclose = () => {
    if (peers.get(remote) === peer) closePeer(remote);
  };

  dc.onmessage = (event) => {
    if (typeof event.data === 'string') {
      handleTextMessage(remote, event.data);
      return;
    }
    if (!(event.data instanceof ArrayBuffer)) return;
    try {
      Y.applyUpdate(doc, new Uint8Array(event.data), remote);
    } catch (e) {
      console.warn(`[P2P] ongeldige update van ${short(remote)}`, e);
    }
  };
}

function sendToPeer(remote, peer, update) {
  const max = peer.pc.sctp?.maxMessageSize || 256 * 1024;
  if (update.byteLength > max) {
    console.warn(`[P2P] update van ${update.byteLength} bytes is te groot voor ${short(remote)} (max ${max})`);
    return;
  }
  try {
    peer.dc.send(update);
  } catch (e) {
    console.warn(`[P2P] versturen naar ${short(remote)} mislukt`, e);
  }
}

/** Stuur elke update naar alle peers, behalve naar de peer waar hij vandaan kwam. */
function broadcastUpdate(update, origin) {
  peers.forEach((peer, remote) => {
    if (remote === origin || peer.dc?.readyState !== 'open') return;
    sendToPeer(remote, peer, update);
  });
}

async function sendSignal(remote, message) {
  const content = await room.sealJSON(keys.signalKey, message, `signal|${pubkey}|${remote}|${currentTopic}`);
  const event = finalizeEvent(
    { kind: KIND_SIGNAL, created_at: nowS(), tags: [['p', remote], ['t', currentTopic]], content },
    secretKey,
  );
  const ok = await publish(event);
  if (!ok) console.warn(`[P2P] signal naar ${short(remote)} kwam bij geen enkele relay aan`);
}

async function handleSignal(event) {
  const topic = acceptEvent(event);
  if (!topic || tagValue(event, 'p') !== pubkey) return;

  const remote = event.pubkey;
  let signal;
  try {
    signal = await room.openJSON(keys.signalKey, event.content, `signal|${remote}|${pubkey}|${topic}`);
  } catch {
    return; // niet van iemand met deze link
  }

  if (signal.type === 'offer' && typeof signal.sdp === 'string') {
    const existing = peers.get(remote);
    // Glare: allebei een offer gestuurd. De laagste pubkey wint.
    if (existing?.initiator && !existing.connected && pubkey < remote) return;
    const peer = await createPeer(remote, false);
    await peer.pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
    await peer.pc.setLocalDescription(await peer.pc.createAnswer());
    await waitForIceGathering(peer.pc);
    if (peers.get(remote) !== peer) return;
    await sendSignal(remote, { type: 'answer', sdp: peer.pc.localDescription.sdp });
  } else if (signal.type === 'answer' && typeof signal.sdp === 'string') {
    const peer = peers.get(remote);
    if (peer?.pc.signalingState === 'have-local-offer') {
      await peer.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
    }
  }
}

// ----------------------------------------------------------------------------
// Nostr-kopie: opslaan alleen als je daar expliciet voor kiest; ophalen
// alleen bij het openen van de link als er niemand anders online is.
//
// Inhoud: AES-GCM(snapshot-key, gzip(Y.encodeStateAsUpdate(...)))
// Event : kind 30078, d = snapshot-tag, ondertekend met een uit de URL
//         afgeleide sleutel. Alle deelnemers schrijven dus als dezelfde pubkey
//         en de relay bewaart alleen de nieuwste versie.
// Bij opslaan voegen we de versie die er al staat samen met de onze (in een
// tijdelijke Y.Doc, het open document verandert niet). Zo overschrijft niemand
// wat een ander eerder opsloeg.
// ----------------------------------------------------------------------------

let nostrBusy = false;

/** Haalt alle gevonden versies op en voegt ze samen in een losse Y.Doc. */
async function fetchSnapshot() {
  const events = await pool.querySync(
    NOSTR_RELAYS,
    { kinds: [KIND_SNAPSHOT], authors: [snapshotPubkey], '#d': [keys.snapshotTag] },
    { maxWait: SNAPSHOT_QUERY_WAIT_MS },
  );
  const merged = new Y.Doc();
  let found = 0;
  for (const event of events) {
    try {
      const update = await room.openSnapshot(keys.snapshotKey, event.content, `snapshot|${keys.snapshotTag}`);
      Y.applyUpdate(merged, update);
      found++;
    } catch (e) {
      console.warn('[Nostr] kon opgeslagen versie niet openen', e);
    }
  }
  return { merged, found };
}

async function saveToNostr() {
  if (nostrBusy || !pool) return;
  const ok = window.confirm(
    'Er komt een versleutelde kopie van dit document op openbare Nostr-relays.\n\n' +
      'Iedereen met de link kan die kopie later openen. Verwijderen kan niet gegarandeerd.\n\nDoorgaan?',
  );
  if (!ok) return;

  nostrBusy = true;
  showToast('Opslaan op Nostr...', 10_000);
  try {
    const { merged } = await fetchSnapshot();
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(doc));
    const content = await room.sealSnapshot(keys.snapshotKey, Y.encodeStateAsUpdate(merged), `snapshot|${keys.snapshotTag}`);
    merged.destroy();
    if (content.length > SNAPSHOT_MAX_CHARS) {
      showToast('Document is te groot om op Nostr op te slaan. Sla het op als bestand.', 5000);
      return;
    }
    const event = finalizeEvent(
      { kind: KIND_SNAPSHOT, created_at: nowS(), tags: [['d', keys.snapshotTag]], content },
      snapshotSecretKey,
    );
    const relays = await publish(event);
    console.log(`[Nostr] ${content.length} tekens opgeslagen op ${relays}/${NOSTR_RELAYS.length} relays`);
    showToast(relays ? `Versleuteld opgeslagen op Nostr (${relays}/${NOSTR_RELAYS.length} relays)` : 'Opslaan op Nostr mislukt: geen relay bereikbaar', 4000);
  } catch (e) {
    console.warn('[Nostr] opslaan mislukt', e);
    showToast('Opslaan op Nostr mislukt');
  } finally {
    nostrBusy = false;
  }
}

/**
 * Bij het openen van de link altijd de versie ophalen die ooit expliciet op
 * Nostr is opgeslagen, en samenvoegen. Geen "wat is nieuwer"-check nodig: een
 * Yjs-state bevat de wijzigingen zelf (ook verwijderingen), dus samenvoegen
 * geeft altijd de vereniging. Is de Nostr-versie ouder dan wat we lokaal of van
 * peers hebben, dan verandert er niets; is hij nieuwer, dan komt precies het
 * ontbrekende erbij. Meerdere peers die tegelijk ophalen: zelfde update, geen
 * probleem.
 */
async function loadFromNostr() {
  nostrBusy = true;
  try {
    const { merged, found } = await fetchSnapshot();
    if (found) {
      const before = yText.toString();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(merged), 'snapshot');
      if (yText.toString() !== before) {
        showToast(before ? 'Aangevuld met wijzigingen uit de versie op Nostr' : 'Document geopend vanaf Nostr', 4000);
      }
    }
    merged.destroy();
  } catch (e) {
    console.warn('[Nostr] ophalen mislukt', e);
  } finally {
    nostrBusy = false;
  }
}

// ----------------------------------------------------------------------------
// Init
// ----------------------------------------------------------------------------

function waitForLocal(persistence) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    persistence.once('synced', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Oude versies gebruikten `docs-p2p-<roomId>` als DB-naam: overzetten en verwijderen. */
async function migrateLegacyDatabase() {
  const legacyName = `docs-p2p-${roomId}`;
  try {
    const dbs = (await indexedDB.databases?.()) || [];
    if (!dbs.some((db) => db.name === legacyName)) return;
    const legacyDoc = new Y.Doc();
    const legacy = new IndexeddbPersistence(legacyName, legacyDoc);
    await waitForLocal(legacy);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(legacyDoc), 'migration');
    await legacy.clearData(); // verwijdert de oude database
    legacyDoc.destroy();
    console.log('[Local] oude database overgezet');
  } catch (e) {
    console.warn('[Local] migratie mislukt', e);
  }
}

async function init() {
  filesBtn.disabled = true; // tot het document geladen is
  roomId = getRoomId();
  keys = await room.deriveRoom(roomId);
  shortId = keys.snapshotTag.slice(0, 8); // afgeleid, niet het geheim zelf

  // Yjs + lokale opslag
  doc = new Y.Doc();
  yText = doc.getText('content');
  yMeta = doc.getMap('meta');
  yMeta.observe(scheduleTitleUpdate);
  // DB-naam is afgeleid, niet het geheim zelf: op GitHub Pages delen alle
  // sites van één account dezelfde origin en dus dezelfde lijst databases.
  const persistence = new IndexeddbPersistence(`docs-p2p-${keys.snapshotTag}`, doc);

  yText.observe((_event, transaction) => {
    scheduleTitleUpdate();
    if (transaction.origin === 'local') return;
    renderFromYjs(transaction.origin); // bij een peer: diens pubkey
    if (markdownMode) renderMarkdownView();
  });

  await waitForLocal(persistence);
  await migrateLegacyDatabase();
  renderFromYjs();
  editorEl.contentEditable = 'true'; // pas bewerken als de lokale kopie geladen is
  viewToggle.disabled = false;
  // De # pas weghalen als het document echt onthouden is, anders raakt de link kwijt.
  if (rememberFile() && setCurrentId(roomId)) removeHash();
  renderTitle();
  docTitleEl.disabled = false;
  filesBtn.disabled = false;
  editorEl.focus();

  doc.on('update', broadcastUpdate);
  doc.on('update', (_update, origin) => {
    if (origin !== 'pod') schedulePodSync();
  });
  startPod().catch((e) => console.warn('[Pod]', e));

  // Nostr
  pool = new SimplePool();
  secretKey = generateSecretKey();
  pubkey = getPublicKey(secretKey);
  updateStatus(); // eigen avatar meteen tonen
  snapshotSecretKey = keys.snapshotSecretKey;
  snapshotPubkey = getPublicKey(snapshotSecretKey);
  console.log(`[Nostr] sessie-identiteit ${short(pubkey)}`);

  statusText.textContent = 'Zoekt peers...';
  await refreshTopics();
  await announcePresence('join');
  presenceTimer = setInterval(() => announcePresence('here'), PRESENCE_INTERVAL_MS);
  updateStatus();

  await loadFromNostr(); // parallel met het zoeken naar peers
}

// Bij weggaan: peers laten weten dat we weg zijn.
window.addEventListener('pagehide', () => {
  clearInterval(presenceTimer);
  announcePresence('leave').catch(() => {});
  [...peers.keys()].forEach(closePeer);
});

init().catch((e) => {
  console.error('[Init] mislukt', e);
  statusText.textContent = 'Fout bij starten';
});
