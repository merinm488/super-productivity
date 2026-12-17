# Holm sync adapter — experimental server spike

This directory is **not yet a working Super Productivity sync provider**. It is a small,
optional Holm App Spec v1 backend to test whether Holm member storage can provide
an atomic file-sync transport. An **unregistered browser-only client transport**
now lives in `packages/sync-providers/src/file-based/holm/holm.ts`; nothing in the
app currently calls it or offers Holm in the settings. The existing SuperSync,
Docker, WebDAV and other sync paths are untouched.

## What is implemented

`api/main.js` exposes `GET /api/holm-sync/session` and `GET`, `HEAD`, `PUT`,
`DELETE /api/holm-sync/file?path=<file>`. The session probe returns the signed-in
member ID (or 401). The file routes store an **opaque** `dataStr` per signed-in
member in `env.holm.app.member.ds`. A DS transaction compares revisions and
mutates atomically; stale writes return 409. Deletes leave tombstones so
revisions never reset after delete/recreate. Force PUT is limited to three
`.bak` artifact names and generated `sync-state__...` files; primary files
cannot be force overwritten. Uploads are capped at 512 KiB per JSON request. PUT/DELETE require an exact same-origin `Origin`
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
npm run sync-providers:build
npm run sync-providers:test
```

Unit tests use mocked storage; the validator checks only confined ingestion.
A real runtime smoke test was also run on **Holm 0.321.0** on a separate,
loopback-only, disposable database (not `~/.holm/data.db`). The `holm/` folder
was deployed under `sp-adapter.holm.localhost`. Host-bound test sessions
confirmed: anonymous GET 401, Alice PUT/GET 200, Bob GET 404, concurrent PUTs
with the same revision producing exactly one 200 and one 409, cross-origin PUT
403, plaintext upload 400, stale DELETE 409, successful DELETE/recreate with
revision increasing from 2 to 4, data persisting after server restart, and
oversized upload 413. A second disposable test confirmed session probe 401/200,
backup force PUT twice (revisions 1 and 2), and primary force PUT refused (409).
Both disposable servers were stopped and test databases removed after testing. This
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
2. Wire the client provider into the app behind an **explicit Holm-only web
   build/configuration** after resolving the safety gaps. The class in
   `@sp/sync-providers/holm` uses same-origin browser `fetch`, maps HTTP 404/409
   to the existing sync errors, checks encrypted transport shapes and refuses
   unsafe primary force writes. It is not registered in the provider factory
   or settings; running package tests does not test any full sync. Respect
   `docs/sync-and-op-log/contributor-sync-model.md` and the file-sync contract.
   Test format v2/v3, first sync, retries, conflict recovery and offline
   multi-client updates. Decide whether file transport is viable or whether
   operation-based sync needs a separate protocol. **Contract gap:** the
   existing file adapter does force-overwrite primary files in some recovery
   paths. Those currently fail closed rather than risk data loss.
3. Design auth for Electron/Android/iOS. Holm browser sessions are domain-scoped;
   this proof uses those sessions only and **cannot yet authenticate native clients**.
   Never copy a browser session cookie into a different origin or embed admin keys.
4. Establish strict client-side encryption (including migration from existing
   providers), production payload size, backup/restore and quota requirements.
   Default Holm Space storage is 100 MB; 512 KiB upload limit is only a spike.
5. Build the Angular SPA locally into `holm/web/`, verify its CSP, static assets
   and service-worker scope; Holm does not build source code during deploy.

Until these are completed this does **not** replace SuperSync/PostgreSQL/Caddy.
