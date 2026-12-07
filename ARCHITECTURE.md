# Docs P2P - Architecture

## Overview
Docs P2P is a collaborative text editor without accounts or a central server. Peers find each other via Nostr, sync live over WebRTC, and can store an encrypted copy of the document on Nostr relays when the user explicitly chooses to. The whole site is static and hosted on GitHub Pages.

```
            Nostr relays (only see random tags + ciphertext)
          ┌──────────────────────────────────────────────┐
          │ presence (ephemeral)   signaling (ephemeral) │
          │ snapshot (only on explicit save, encrypted)  │
          └───────▲──────────────────────────────▲───────┘
                  │                              │
┌─────────────────┴──┐   WebRTC DataChannel  ┌───┴────────────────┐
│ Client A           │◄─────── Yjs ─────────►│ Client B           │
│ Yjs + IndexedDB    │   (DTLS, end-to-end)  │ Yjs + IndexedDB    │
└────────────────────┘                       └────────────────────┘
```

## Files

| File | Purpose |
|---|---|
| `index.html` | Markup + Content-Security-Policy |
| `styles.css` | Styles, self-hosted fonts |
| `app.js` | Editor, Nostr, WebRTC, snapshots |
| `room.js` | Key derivation and encryption (WebCrypto) |
| `pod.js` | Solid pod: login, encrypted files, merging the document list |
| `vendor.js` | **Generated.** Bundle of yjs, y-indexeddb, nostr-tools, DOMPurify, solid-oidc-client-browser |
| `fonts/` | **Generated.** IBM Plex woff2 |
| `src/vendor-entry.js`, `build.mjs`, `package.json` | Build for `vendor.js` (excluded from Jekyll via `_config.yml`) |

Rebuild after changing dependencies: `npm install && npm run build`, then commit `vendor.js` and `fonts/`. GitHub Pages does not run a build step.

## The room secret

The URL fragment (`#…`) is the only secret. Browsers never send it to the server. New rooms use 256 random bits (43 characters, base64url). Old 32-character hex links are still accepted. Shorter IDs are refused.

`room.js` derives independent values with HKDF-SHA256 (salt `docs-no-cloud/v1`):

| info | Used as | Public? |
|---|---|---|
| `topic/<hour>` | `t` tag for presence/signaling, rotates every hour | yes |
| `signal-key` | AES-GCM key for presence + signaling | no |
| `snapshot-key` | AES-GCM key for the backup | no |
| `snapshot-tag` | `d` tag of the backup, IndexedDB name, short ID in file names | yes |
| `snapshot-nostr-sk` | shared Nostr signing key for the backup | no (its pubkey is public) |

None of the public values reveal the URL.

Ciphertext format: `base64(version | iv(12) | AES-GCM ciphertext+tag)`. The AAD binds each message to its context (sender pubkey, recipient, tag), so a message cannot be replayed elsewhere.

## Nostr usage

| Kind | Type | Tags | Content |
|---|---|---|---|
| 21078 presence | ephemeral | `t` = topic | `{type: join\|here\|leave}` encrypted, AAD `presence\|sender\|topic` |
| 21079 signaling | ephemeral | `p` = recipient, `t` = topic | `{type: offer\|answer, sdp}` encrypted, AAD `signal\|sender\|recipient\|topic` |
| 30078 snapshot | parameterized replaceable | `d` = snapshot-tag | gzip(Yjs state), encrypted |

- **Identities.** Each session uses a fresh, random keypair for presence and signaling. Snapshots are signed with the key derived from the room. All participants therefore publish as the same pubkey, and relays keep only the newest version.
- **Subscriptions** cover the topics for the previous, current and next hour, to tolerate clock skew and the hourly switch.
- **Relays:** nos.lol, relay.snort.social, nostr.mom, relay.nostr.net. Tested for ephemeral forwarding and 50 KB replaceable events. Keep the list in `app.js` in sync with `connect-src` in the CSP.

## Connection flow

1. Load local state from IndexedDB, then enable the editor.
2. Subscribe to presence and signaling, then announce `join` (and `here` every 30 s).
3. On a valid presence event, the peer with the lower pubkey creates the offer. The higher peer answers a `join` with an immediate `here`.
4. Signaling is non-trickle: the client waits for ICE gathering, then sends one full SDP per direction. The SDP holds the DTLS fingerprint and is authenticated with the room key, so a relay cannot man-in-the-middle the DataChannel.
5. When the DataChannel opens, both sides send `Y.encodeStateAsUpdate(doc)`. After that, every update goes to every peer except the one it came from.
   Binary messages are Yjs updates. Text messages are JSON: `{type: 'cursor', offset}` is the caret as a text offset in the rendered editor, or `null` when the caret is not in the editor or the sender is in the Markdown view. `{type: 'profile', name}` is the display name, sent on open and on change. Names never go into the Yjs document (so not into the snapshot on Nostr). Each browser keeps its own name in localStorage. Clients ignore message types they do not know.
6. On `failed`, `disconnected` or `closed`, the peer is dropped. The next presence event reconnects it.

## My documents

Every document opened in this browser is added to `docs-p2p-files` in localStorage: `[{id, title, titleAt, openedAt}]`. The title is `title` in the Yjs map `meta`, shared with everyone who has the link (and included in an encrypted snapshot). Without one, it is the first line of text. The `id` is the room secret, so anyone who can read this list can open every document in it. Once the document is in the list, the `#…` is removed from the address bar. The open document is kept per tab in sessionStorage (`docs-p2p-current`). If storage is unavailable, the `#…` stays. Without a `#…`, the app opens the tab's document, else the most recent one, else a new one. On `<user>.github.io` that includes the user's other Pages sites (see Shared origin below).

## Solid pod (optional)

**Your own avatar (top right) → Solid-pod koppelen** links a pod at solidcommunity.net, the only provider the CSP allows. The app stores two kinds of files under `/private/docs-p2p/`:

| File | Content | Key |
|---|---|---|
| `index.txt` | the "My documents" list | PBKDF2-SHA256 (600 000 iterations) of a password the provider does not know |
| `docs/<pod-file>.txt` | gzip(Yjs state) per document | `pod-key`, derived from the room secret |

- **Login.** Solid-OIDC with PKCE and DPoP. The redirect URL never contains a `#…`; the open document is remembered in sessionStorage. The refresh token and the non-extractable keys are kept in IndexedDB, so a reload needs no new login and no password.
- **Sync.** Automatic: on load, 10 s after a change, when the tab is hidden and before switching documents. Always read, merge, and write only if something is new. Writes use `If-Match`/`If-None-Match`, so two devices never overwrite each other; on a conflict the client reads and merges again.
- **Removed documents.** The list keeps `sha256(id)` with a timestamp, so a removed document does not come back from another device. Opening it again restores it. The encrypted document file stays in the pod.
- **What the provider sees.** The number, size and times of the files, and the IP address. Not the contents, titles or links.
- **Only the owner** reads and writes the pod. Others still get the document from peers or Nostr.

## Snapshots (explicit save to Nostr)

Nothing is stored on Nostr automatically. A snapshot exists only after someone chooses **Opslaan → Op Nostr**.

- **Saving.** Asks for confirmation, then fetches the current snapshot and merges it with the open document in a temporary `Y.Doc`. Because the content is CRDT state, nobody overwrites what someone else saved earlier. The open document itself does not change.
- **Loading.** Never through **Openen**: that opens only files. Every time the link is opened, the client fetches the snapshot in parallel with peer discovery and applies it as a Yjs update. No "which is newer" check is needed. Yjs state contains the changes themselves, including deletions, so merging always gives the union. An older snapshot adds nothing and does not bring deleted text back. A newer one adds exactly what is missing. Several peers fetching at once is harmless: it is the same update. The cost is one read request per open. Relays see when the document is opened, not what is in it.
- **Size limit.** Snapshots larger than 60 000 characters are refused, because relays commonly cap events at around 64 KB. Text compresses well: 70 KB of Yjs state became 452 characters.
- **Persistence.** Relays guarantee nothing. The local copy (IndexedDB and Save as file) stays the primary storage.

## Editor

- **Data model.** The editor is a `contenteditable` element whose HTML is stored in a `Y.Text`. Local edits go in as a minimal prefix/suffix diff, so concurrent edits in different places merge. A real structured binding (y-prosemirror / TipTap / BlockNote) would be the next step.
- **Sanitizing.** All HTML passes DOMPurify with an allowlist of formatting tags and no attributes. This covers peer content, opened files and exports.

## Security model

**Protected:**
- The document content and the URL are hidden from relays and network observers.
- Only holders of the link can discover peers, connect, or read and write the snapshot.
- Script injection from peers or files is blocked twice: by DOMPurify, and by a CSP that allows only `script-src 'self'`.
- No third-party code or fonts are loaded at runtime.

**Not protected / known limits:**
- **Anyone with the link has full read and write access.** Access cannot be revoked; the only way is to move to a new link.
- **No forward secrecy.** If a link leaks, any snapshot still on a relay can be decrypted. That only applies to documents someone explicitly saved to Nostr.
- **Metadata stays visible.** Relays see room tags, timing, event sizes and session pubkeys. STUN servers (Google) and peers see IP addresses.
- **Shared origin.** On `<user>.github.io`, all of that user's Pages sites share one origin and can read this app's IndexedDB. A custom domain avoids that. Database names are derived values, but the "My documents" list and the content do hold secrets. Such a site can also use a linked pod's login.
- **No clickjacking protection.** `frame-ancestors` cannot be set through a `<meta>` CSP, and GitHub Pages does not allow custom headers.
- **Size limits.** A single DataChannel message is capped by `sctp.maxMessageSize` (often 256 KB), and snapshots by the 60 000-character limit.
