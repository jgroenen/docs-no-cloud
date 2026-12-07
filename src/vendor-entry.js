// Alle externe libraries, gebundeld tot één lokaal bestand (vendor.js).
// Zo draait er geen code van een CDN en is er precies één Yjs-instantie.
export * as Y from 'yjs';
export { IndexeddbPersistence } from 'y-indexeddb';
export { SimplePool } from 'nostr-tools/pool';
export { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
export { default as DOMPurify } from 'dompurify';
export { SessionCore as SolidSession } from '@uvdsl/solid-oidc-client-browser/core';
