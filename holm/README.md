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

Unit tests use mocked storage; the validator checks only confined ingestion.
A real runtime smoke test was also run on **Holm 0.321.0** on a separate,
loopback-only, disposable database (not `~/.holm/data.db`). The `holm/` folder
was deployed under `sp-adapter.holm.localhost`. Host-bound test sessions
confirmed: anonymous GET 401, Alice PUT/GET 200, Bob GET 404, concurrent PUTs
with the same revision producing exactly one 200 and one 409, cross-origin PUT
403, plaintext upload 400, stale DELETE 409, successful DELETE/recreate with
revision increasing from 2 to 4, data persisting after server restart, and
oversized upload 413. The disposable server was stopped after testing. This
is **not** a real Super Productivity client test. The installed binary is
0.321.0; the linked Holm reference is 0.327.0. Re-run on the target version.

To reproduce with a new local Holm instance, review/accept its exact current
licence for that test DB, initialize in development mode on loopback, start
with dev login enabled, deploy `./holm --spec-v1`, create two test users and
exact-host-bound sessions with `holm test create-user` and `holm test
create-session`, then call the app host. Do not use a production database or
expose development login to the network. No `web/` build has been produced;
no real user data should be uploaded.

## Before calling this an adapter

1. Complete the Holm spike: storage quota, larger real encrypted file-based
   envelopes, SPA/static build, service worker, and authentication beyond browser
   sessions. Exercise real clients and repeat against the intended Holm version.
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
