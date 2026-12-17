# Holm sync adapter — experimental web-only fork

This fork adds an **opt-in Holm web build** with Holm as a selectable sync
provider. It uses the existing local-first file-sync engine and requires a
Holm browser session and client-side encryption password before syncing.
The ordinary npm/Docker builds and other sync providers remain available.
This is not a replacement for SuperSync's operation API, native clients, or
production deployments; read the limitations below before trying it.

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
transaction compares revisions and mutates atomically; stale writes return 409. Deletes leave tombstones so revisions never reset after delete/recreate. Force PUT is limited to three
`.bak` artifact names and generated `sync-state__...` files; primary files
cannot be force overwritten. Uploads are capped at 512 KiB per JSON request.
PUT/DELETE require an exact same-origin `Origin` header. The server rejects
plaintext file markers and malformed ciphertext shapes,
but **cannot verify encryption**: the future client provider must encrypt before
upload, require a key, and reject plaintext downloads. The body-shape check alone
is not a security guarantee.

Illustrative wire shape (not copy-paste runnable: `dataStr` must be produced
by Super Productivity's encryption code). Use only on a disposable Holm node
while signed in at the app's host:

```js
await fetch('/api/holm-sync/snapshot', {
  method: 'PUT',
  headers: {
    'Content-Type': 'application/json',
    'X-SP-Sync-Member': '<member ID returned by /api/holm-sync/session>',
  },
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
node scripts/build-holm-web.mjs  # opt-in build into ignored holm/web/
# Then, on a disposable node only:
holm app deploy ./holm --spec-v1 --host sp-adapter.holm.localhost
# Configure a real Holm sign-in method for production; dev-login is loopback only.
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

The opt-in web build puts Holm in the provider dropdown. A regular
`npm run buildFrontend:prodWeb` build did not show Holm in the default
settings (unit-tested); the alternate build is selected solely by the
`HOLM_WEB_BUILD=true` Angular compile-time define. `holm/web/` is generated
locally and ignored by Git. A source tag alone is not a deployable app. The
Holm build uses the `v20.3.2` empty Today illustration, hint, and **Add more**
button with the newer sync engine. This is not a rollback of other screens.

The production web build was copied to `holm/web/`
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
conditional delete succeeded. The app-side file-sync adapter calls
`HolmFileSyncProvider.uploadSnapshotPair` when Holm commits a snapshot.
Run the live transport test only against a disposable loopback Holm node. Set
`HOLM_TEST_ORIGIN` to its HTTP app origin, `HOLM_TEST_SESSION_A/B` to separate
exact-host sessions for **one** test member, `HOLM_TEST_SESSION_OTHER` to a
session for a **different** test member, and optionally `HOLM_TEST_CHROMIUM`
to a local Chromium executable. Do **not** use production session tokens.
This test exercises the transport with test data; it does not exercise the
Super Productivity UI. `holm/tests/app-sync.e2e.mjs` does: on a fresh
disposable node, two independent signed-in browser contexts set the same
password, sync a real task from browser A to B, add a task on B and sync it
back to A. The v2 test passed on Holm 0.321.0 and verified that the stored
sync file is marked encrypted, contains no plaintext task title, and both
tasks remain visible after A reloads. An optional `HOLM_TEST_OFFLINE=1` run
then disconnected both browsers, created a different task in each, brought
A online to upload first, brought B online to download and upload, and had A
pull B's task. Both edits remained visible after A reloaded. This is a
**sequential reconnect of disjoint edits**. The first real app test exposed a
bundler-specific error-class identity mismatch: the provider's 404 was not
recognized by the file-format discovery code. The app factory now maps the
known package errors to the app's error constructors, with a browser test
covering empty-remote discovery and CAS/auth error identity. Set
`HOLM_TEST_ORIGIN`, `HOLM_TEST_SESSION_A/B` (same member), and optional
`HOLM_TEST_CHROMIUM`; never use real credentials. `HOLM_TEST_RACE=1` adds a
controlled **app-level primary PUT race**: the test intercepts both app calls
at `window.fetch` before the PWA service worker, then releases them together.
Two fresh-node runs each returned one 200 and one 409; the losing browser kept
its edit, retried without choosing a destructive conflict option, and both
browsers displayed both edits after reload. This covers disjoint-task 409
recovery, not same-task semantic conflicts. On a separate fresh disposable node,
`HOLM_TEST_SAME_TASK=1` runs an overlapping-title test: both signed-in browsers
rename the same synced task while offline, A edits and reconnects first, and
B edits later and reconnects second. On Holm 0.321.0, B downloaded A's write
and uploaded the resolution. Both browsers displayed B's later title on the
same task ID after reload, with no whole-state conflict choice. The older title
was no longer the active title; this does not establish recovery of the losing
value or preservation of different fields edited on the same task. The v2
primary was still encrypted. `holm/tests/app-first-upload.e2e.mjs`
races two **different pre-existing local task sets** against an empty Holm store.
One first upload was accepted (200), the other refused (409). On retry the
loser retained its own task and the winner's encrypted primary remained
unchanged, but Super Productivity opened its existing **binary conflict**.
The Holm-only first-conflict view now removes Keep local/Keep remote (the
component rejects those choices too), offers **Download this device's backup**
and leaves Cancel available. The test downloaded a plaintext backup containing
the losing task, verified the accepted encrypted remote primary was unchanged,
and cancelled without deleting either side. The UI cannot prove that a browser
actually saved the downloaded file—verify it yourself and store it privately.
This is a **safe stop and export**, not an automatic merge or complete import
workflow. On the winning device, separately use Settings → Sync & Backup →
Import/Export → Export Data to save its plaintext full backup. Do not use
**Import from File** to combine the two: it replaces data. Keep both devices
and both backups until a safe merge path exists. See
[first-sync migration research](./first-sync-migration.md) for the read-only,
privacy-safe backup analyzer. Its `REVIEW_ONLY` result does **not** produce or
authorize a merged import. A v3/Surgical sync attempt did **not** converge; the Holm option now hides
and overrides that setting and the adapter forces v2. This is NOT yet a
restore, rotation, scale or node-durability test. The installed Holm binary
is 0.321.0; the linked reference is 0.327.0. Re-run on the target version.

To reproduce with a new local Holm instance, review/accept its exact current
licence for that test DB, initialize in development mode on loopback, start
with dev login enabled, deploy `./holm --spec-v1`, create two test users and
exact-host-bound sessions with `holm test create-user` and
`holm test create-session`, then call the app host. Do not use a production
database or expose development login to the network. No real user data
should be uploaded.

## Package a candidate for testing

From a clean committed checkout with `npm ci` completed (including lifecycle
scripts), run `node scripts/build-holm-web.mjs --package`. This needs the Holm
CLI and `tar`. It builds the web app without reading `.env` or embedding the
local environment values used by ordinary builds. It stages only the runtime
manifest, API, and built web app with license notices, then checks v1 ingestion.
The command prints a commit-named directory under `.tmp/` containing
`holm-app.tar.gz` and `holm-app.tar.gz.sha256`. It does not deploy, tag, or publish.

Unpack in a new directory and validate before deploying. Run the deployment
only with `HOLM_DB_PATH` set to a running **disposable loopback** node's test
database, never the default database. Use synthetic tasks and the exact-host
test sessions described above.

```sh
# Run from the candidate directory printed by the build.
shasum -a 256 -c holm-app.tar.gz.sha256
mkdir extracted
tar -xzf holm-app.tar.gz -C extracted
holm app validate ./extracted/holm --spec-v1
HOLM_DB_PATH=/absolute/path/to/disposable/data.db \
  holm app deploy ./extracted/holm --spec-v1 --host sp-adapter.holm.localhost
```

The checksum checks the downloaded archive's bytes against the supplied
checksum file; it is not a signature or an acceptance-test result. Keep the
archive and checksum together and record the source revision and Holm version
when reporting test results. Review the archive before attaching it to a fork
release; if a tag's checkout itself must be deployable, it needs separately
reviewed web assets. Neither release path is automatic.

## Remaining work before production use

1. **Recovery and conflicts:** v2 two-browser sync, sequential offline disjoint
   edits and a forced simultaneous disjoint-task 409 all converged. Racing
   two independent **first uploads** stopped safely. The losing client gets
   a local export and Cancel, but the two histories are **not merged**. The
   read-only analyzer in `holm/tools/analyze-first-sync.mjs` inventories a
   narrow, current-shape subset and refuses ambiguous inputs; it never writes
   or imports. Design and test a real non-destructive full-state migration for tasks, projects,
   archives and settings before advertising this as a general sync backend.
   Do not treat a full-backup import as a merge: it replaces data. Then test
   same-task edits beyond the later-title case (especially disjoint fields and
   reverse ordering), restore points and password rotation through the app UI.
   Holm's atomic snapshot pair does not allow unconditional primary overwrite;
   never relax CAS just to make the conflict dialog go away.
2. **Split-file sync:** a v3/Surgical two-browser run failed to converge. Holm
   now forces v2 even when an inherited setting requests v3. Diagnose the
   state/ops ordering and test crash windows, retries and quota before enabling
   v3. Existing v3 data must fail closed, not be silently replaced with v2.
3. **Account changes:** `HolmFileSyncProvider` pins one member, so a changed
   session is refused. There is no explicit account-switch/rebind workflow;
   the file adapter's local cursor is keyed by provider ID. Design a safe
   switch with an export, handling of unsynced edits and target invalidation,
   and test a switch during an upload. Never auto-rebind on page reload.
4. **Capacity and operations:** 512 KiB JSON requests and Holm's default
   100 MB Space quota are only suitable for a prototype. Measure encrypted
   full-state snapshots, backups, retention and node-level backup/restore.
   The server checks ciphertext _shape_, not proof of encryption; the app's
   mandatory-password setup and download-side key checks remain essential.
5. **Platform and release:** browser sign-in is exact-host scoped. Native
   Electron/Android/iOS authentication is unimplemented; do not transfer
   browser cookies or embed node-admin keys. Re-test on the target Holm binary
   (these runs used 0.321.0), validate a tagged install including reviewed
   `web/` assets, and document known limitations before distributing it.

Until these are complete this is an experimental web-only alternative, **not**
a production replacement for SuperSync/PostgreSQL/Caddy.
