# Holm sync adapter — experimental server spike

This directory is **not yet a working Super Productivity sync provider**. It is a small,
optional Holm App Spec v1 backend to test whether Holm member storage can provide
an atomic file-sync transport. The existing SuperSync, Docker, WebDAV and other
sync paths are untouched. Nothing in the app currently calls this endpoint.

## What is implemented

`api/main.js` exposes `GET`, `HEAD`, `PUT` and `DELETE /api/holm-sync/file?path=<file>`.
It stores an **opaque** `dataStr` per signed-in member in `env.holm.app.member.ds`.
A DS transaction compares revisions and mutates atomically; stale writes return 409.
Deletes leave tombstones so revisions never reset after delete/recreate. Uploads are
capped at 512 KiB per JSON request. PUT/DELETE require an exact same-origin `Origin`
header. The server rejects plaintext file markers and malformed ciphertext shapes,
but **cannot verify encryption**: the future client provider must encrypt before
upload, require a key, and reject plaintext downloads. The body-shape check alone
is not a security guarantee.

Example *after deploying to a disposable Holm node*, while signed in at the
app's host (use a same-origin browser request, not an unauthenticated curl):

```js
await fetch('/api/holm-sync/file?path=sync-data.json', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ dataStr: 'pf_CE3__<base64-encrypted-envelope>', revToMatch: null }),
});
```

The response is `{ "rev": "1" }`; GET returns `{ "rev": "1", "dataStr": "..." }`.
An existing file requires that revision on PUT. DELETE requires an
`X-Sync-Revision` header with the current revision.

## Local checks

```sh
node --test holm/tests/api.test.mjs
holm app validate ./holm --spec-v1
```

These use mocked storage / Holm's static ingestion validator; **they do not
establish actual Holm transaction semantics or deployed runtime compatibility**.
Real Holm runtime tests on a fresh test DB require explicit acceptance of Holm's
licence for that DB. Do not use the pre-existing `~/.holm/data.db` for these tests.
Do not put real data here yet. No `web/` build has been produced, and no node has
been deployed or tested.

## Before calling this an adapter

1. Spike on a disposable Holm node: concurrent conditional writes, session
   isolation, tombstones, storage quota, request-body ceiling, SPA/static build
   and service worker. Exercise real clients with a real Holm binary.
2. Add a client provider within `packages/sync-providers` and app-side factory
   wiring, respecting `docs/sync-and-op-log/contributor-sync-model.md` and the
   existing file-based sync contract. Test format v2/v3, first sync, retries,
   conflict recovery and offline multi-client updates. Decide whether a file
   transport is appropriate or operation-based sync needs a separate protocol.
   **Current contract is incomplete:** the file adapter force-overwrites backup
   and generated state files, while this spike rejects all unconditional writes.
   Never extend force overwrite to the primary sync file without a recovery design.
3. Design auth for Electron/Android/iOS. Holm browser sessions are domain-scoped;
   this proof uses those sessions only and **cannot yet authenticate native clients**.
   Never copy a browser session cookie into a different origin or embed admin keys.
4. Establish strict client-side encryption (including migration from existing
   providers), production payload size, backup/restore and quota requirements.
   Default Holm Space storage is 100 MB; 512 KiB upload limit is only a spike.
5. Build the Angular SPA locally into `holm/web/`, verify its CSP, static assets
   and service-worker scope; Holm does not build source code during deploy.

Until these are completed this does **not** replace SuperSync/PostgreSQL/Caddy.
