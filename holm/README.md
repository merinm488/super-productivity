# Holm sync adapter — experimental server spike

This directory is **not yet a working Super Productivity sync provider**. It is a small,
optional Holm App Spec v1 backend to test whether Holm member storage can provide
an atomic file-sync transport. An **unregistered browser-only client transport**
now lives in `packages/sync-providers/src/file-based/holm/holm.ts`; nothing in the
app currently calls it or offers Holm in the settings. The existing SuperSync,
Docker, WebDAV and other sync paths are untouched.

## What is implemented

`api/main.js` exposes `GET /api/holm-sync/session`, `PUT /api/holm-sync/snapshot`,
and `GET`, `HEAD`, `PUT`, `DELETE /api/holm-sync/file?path=<file>`. The session
probe returns the signed-in member ID (or 401). The snapshot route accepts
`{primaryPath:"sync-data.json"|"sync-ops.json",dataStr,revToMatch}`. It checks
the primary's revision (null means **create only**) before atomically writing
both its `.bak` and primary in one DS transaction. A stale request changes
neither file and returns 409; it does not implement an unconditional restore.
The file routes store an **opaque** `dataStr` per signed-in member in
`env.holm.app.member.ds`. For every file/snapshot request, a configured client
sends its pinned member ID in `X-SP-Sync-Member`; Holm compares it against the
current session before touching storage. This ID is not a credential. A DS
transaction compares revisions and
mutates atomically; stale writes return 409. Deletes leave tombstones so
revisions never reset after delete/recreate. Force PUT is limited to three
`.bak` artifact names and generated `sync-state__...` files; primary files
cannot be force overwritten. Uploads are capped at 512 KiB per JSON request.
PUT/DELETE require an exact same-origin `Origin` header. The server rejects
plaintext file markers and malformed ciphertext shapes,
but **cannot verify encryption**: the future client provider must encrypt before
upload, require a key, and reject plaintext downloads. The body-shape check alone
is not a security guarantee.

Example _after deploying to a disposable Holm node_, while signed in at the
app's host (use a same-origin browser request, not an unauthenticated curl):

```js
await fetch('/api/holm-sync/snapshot', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    primaryPath: 'sync-data.json',
    dataStr: 'pf_CE3__<base64-encrypted-envelope>',
    revToMatch: null, // create primary and backup together, only when absent
  }),
});
```

The response is `{ "rev": "1" }`; GET `/api/holm-sync/file?path=sync-data.json`
returns `{ "rev": "1", "dataStr": "..." }`. A later snapshot needs the current
primary revision on PUT. DELETE requires an `X-Sync-Revision` header.

## Local checks

```sh
node --test holm/tests/api.test.mjs
holm app validate ./holm --spec-v1
npm run sync-providers:build
npm run sync-providers:test
node scripts/build-holm-web.mjs  # builds the existing web app into ignored holm/web/
# Then, on a disposable node only:
holm app deploy ./holm --spec-v1 --host sp-adapter.holm.localhost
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
Both disposable servers were stopped and test databases removed after testing.

The existing production web build was subsequently copied to `holm/web/`
(809 files, ~23 MB after source maps are excluded), validated and deployed to
another disposable loopback-only Holm 0.321.0 node. Root, SPA fallback, `sw.js`,
`ngsw-worker.js` and `ngsw.json` served successfully. A signed-in Chromium
context rendered the real Super Productivity UI with zero console/page errors,
a controlled service worker and a valid Holm `/api/holm-sync/session` response.
**Run npm lifecycle scripts** when installing dependencies: the first build
with `npm ci --ignore-scripts` had a runtime Typia transform error. After
`npm run prepare` and a rebuild, the app booted correctly.

`holm/tests/live-transport.mjs` then passed with two isolated Chromium browser
contexts signed in as the same disposable member: real `@sp/sync-core`-encrypted
payload was uploaded/read and decrypted. A third context signed in as another
member got 403 with the first member's pinned ID and 404 for its own empty
store. `HolmFileSyncProvider` now pins a member ID in its private config, and
reads/writes fail closed if that session changes. Holm reserves `X-Holm-*`
headers, so the binding uses `X-SP-Sync-Member` (the first attempted header was
not visible to app code). A later disposable-node run tested
two simultaneous snapshot commits at the same revision: one won, one got 409,
and the backup and primary both held the winner. Data survived a page reload;
conditional delete succeeded. The app-side file-sync adapter now knows how
to call `HolmFileSyncProvider.uploadSnapshotPair`, but that path is **not reached
by a real app sync yet** because Holm is not registered as an app provider.
Run the live test only against a disposable loopback Holm node. Set
`HOLM_TEST_ORIGIN` to its HTTP app origin, `HOLM_TEST_SESSION_A/B` to separate
exact-host sessions for **one** test member, `HOLM_TEST_SESSION_OTHER` to a
session for a **different** test member, and optionally `HOLM_TEST_CHROMIUM`
to a local Chromium executable. Do **not** use production session tokens.
This test exercises the transport with test data;
it is **not** Super Productivity's own end-to-end sync, offline merge or
conflict-recovery path. The installed Holm binary is 0.321.0; the linked
reference is 0.327.0. Re-run on the target version.

To reproduce with a new local Holm instance, review/accept its exact current
licence for that test DB, initialize in development mode on loopback, start
with dev login enabled, deploy `./holm --spec-v1`, create two test users and
exact-host-bound sessions with `holm test create-user` and
`holm test create-session`, then call the app host. Do not use a production
database or expose development login to the network. `holm/web/` is generated and ignored
by Git; the first release tag would need a reviewed, committed build artifact.
No real user data should be uploaded.

## Before calling this an adapter

1. The app-side file-sync adapter now detects an atomic snapshot-capable
   provider and calls `uploadSnapshotPair` instead of a backup-first forced
   pair. Its target-generation proxy guards the new write, and a 409 never
   falls back to two writes; all existing providers keep their old behavior.
   **Not yet exercised by an app-level Holm sync:** the provider is not
   registered in the app factory, so the real first-sync workflow remains
   unverified. Cover v2/v3 first sync, restore, rotation, concurrent clients
   and unsynced edits with app E2E before enabling it. Null means create-only;
   an explicit restore needs an observed primary revision and a clear 409
   recovery path. In v3, state precedes ops: ensure a losing commit leaves
   only safe orphan state and does not silently fill quota.
2. Finish the account-switch workflow before exposing the provider. The client
   now pins a member ID in its private config, and Holm rejects requests with
   a mismatched session on every read/write. This **halts sync** instead of
   reusing another member's cursor, but does not offer a safe switch/rebind UI.
   The file adapter keys
   persisted cursors/revisions by provider ID, and its target invalidation is
   wired to config changes, not Holm sign-in changes. Design an explicit switch
   with backup/export, target invalidation and unsynced-edit handling; do not
   reset on a same-member reload. Add app-level tests for session changes during
   an upload and for switching back to the original member.
3. Wire the client provider into the app behind an **explicit Holm-only web
   build/configuration** after resolving these safety gaps. The class in
   `@sp/sync-providers/holm` uses same-origin browser `fetch`, maps HTTP 404/409
   to the existing sync errors, checks encrypted transport shapes and refuses
   unsafe primary force writes. It is not registered in the provider factory
   or settings; running package tests does not test any full sync. Respect
   `docs/sync-and-op-log/contributor-sync-model.md` and the file-sync contract.
   Test format v2/v3, first sync, retries, conflict recovery and offline
   multi-client updates. Missing-key setup and a cancelled password prompt
   must refuse uploads; the server's ciphertext-shape check alone does not
   enforce E2EE. Browser log-in is not automatically part of the app's own
   provider setup UI.
4. Design auth for Electron/Android/iOS. Holm browser sessions are domain-scoped;
   this proof uses those sessions only and **cannot yet authenticate native clients**.
   Never copy a browser session cookie into a different origin or embed admin keys.
5. Establish strict client-side encryption (including migration from existing
   providers), production payload size, backup/restore and quota requirements.
   Default Holm Space storage is 100 MB; 512 KiB upload limit is only a spike.
6. Confirm the generated SPA's CSP, static assets and service-worker scope
   on the target Holm version, then ship the built assets with a release tag;
   Holm does not build source code during deploy.

Until these are completed this does **not** replace SuperSync/PostgreSQL/Caddy.
