// Experimental, browser-only file transport. NOT a SuperSync protocol implementation.
// Bodies are opaque: the client must perform Super Productivity encryption and merging.
const COLLECTION = 'sync_files';
const MAX_BYTES = 512 * 1024;
const SNAPSHOT_PATH = '/api/holm-sync/snapshot';
// The file adapter force-writes backup artifacts and freshly generated state
// blobs. Primary/ops files must NEVER bypass CAS on this transport.
const forceSafePath = (path) =>
  ['sync-data.json.bak', 'sync-ops.json.bak', 'sync-state.json.bak'].includes(path) ||
  /^sync-state__[0-9]+__[A-Za-z0-9_-]+\.json$/.test(path);
const noCache = { 'Cache-Control': 'no-store' };
// Same wire marker produced by the file-based client. This checks shape, NOT
// encryption authenticity; only the client's encryption password can do that.
const encryptedFile = (dataStr) => {
  const match = /^pf_C?E\d+(?:\.\d+)?__([A-Za-z0-9+/]+={0,2})$/.exec(dataStr);
  if (!match || match[1].length % 4 !== 0) return false;
  const padding = match[1].endsWith('==') ? 2 : match[1].endsWith('=') ? 1 : 0;
  return (match[1].length / 4) * 3 - padding >= 28;
};

const reply = (body, status = 200) => Response.json(body, { status, headers: noCache });
const fail = (code, status) => reply({ error: code }, status);
const validRev = (rev) =>
  rev === null || (typeof rev === 'string' && /^[1-9][0-9]*$/.test(rev));
const matchesRev = (doc, rev) =>
  doc && !doc.deleted ? String(doc.revision) === rev : rev === null;
const writeFile = (tx, path, dataStr, doc) => {
  const revision = doc ? doc.revision + 1 : 1;
  if (doc)
    tx.update(
      COLLECTION,
      { id: doc.id },
      { $set: { dataStr, deleted: false, revision } },
    );
  else tx.insert(COLLECTION, { path, dataStr, deleted: false, revision });
  return String(revision);
};

async function readUpload(request) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json'))
    return { error: fail('JSON_REQUIRED', 415) };
  // Limit the raw JSON request, not only its encoded dataStr. Never log the body.
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES)
    return { error: fail('PAYLOAD_TOO_LARGE', 413) };
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BYTES)
    return { error: fail('PAYLOAD_TOO_LARGE', 413) };
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { error: fail('INVALID_JSON', 400) };
  }
}

// The path is a query parameter, never a URL path segment (Holm rejects encoded slashes).
const validPath = (path) =>
  typeof path === 'string' &&
  path.length > 0 &&
  path.length <= 256 &&
  !path.startsWith('/') &&
  !path.endsWith('/') &&
  path
    .split('/')
    .every(
      (segment) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(segment) && segment !== '..',
    );

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/holm-sync/session') {
      if (request.method !== 'GET') return fail('METHOD_NOT_ALLOWED', 405);
      const member = env.holm.auth.getMember();
      return member ? reply({ memberId: member.id }) : fail('UNAUTHORIZED', 401);
    }
    if (url.pathname !== '/api/holm-sync/file' && url.pathname !== SNAPSHOT_PATH)
      return env.holm.web.fetch(request);
    if (url.pathname === SNAPSHOT_PATH && request.method !== 'PUT')
      return fail('METHOD_NOT_ALLOWED', 405);
    if (
      url.pathname !== SNAPSHOT_PATH &&
      !['GET', 'HEAD', 'PUT', 'DELETE'].includes(request.method)
    )
      return fail('METHOD_NOT_ALLOWED', 405);
    if (!env.holm.auth.isLoggedIn()) return fail('UNAUTHORIZED', 401);
    // A pinned client must not apply provider-A's cached revision/cursor to
    // provider-B's member storage after a browser sign-in switch. Check on EACH
    // request, including reads, under the session Holm authenticated now.
    const member = env.holm.auth.getMember();
    if (!member || request.headers.get('X-SP-Sync-Member') !== member.id) {
      return fail('MEMBER_MISMATCH', 403);
    }

    // Holm sessions belong to this exact host. Do not accept cross-origin cookie writes.
    if (request.method === 'PUT' || request.method === 'DELETE') {
      const origin = request.headers.get('Origin');
      if (origin !== url.origin) return fail('ORIGIN_REQUIRED', 403);
    }

    const ds = env.holm.app.member.ds;
    if (url.pathname === SNAPSHOT_PATH) {
      const { body, error } = await readUpload(request);
      if (error) return error;
      if (
        !body ||
        typeof body !== 'object' ||
        !['sync-data.json', 'sync-ops.json'].includes(body.primaryPath) ||
        !validRev(body.revToMatch) ||
        !encryptedFile(body.dataStr)
      )
        return fail('INVALID_REQUEST', 400);
      const primary = body.primaryPath;
      const backup = `${primary}.bak`;
      // Check the primary BEFORE touching the backup. Holm DS makes both writes
      // visible together or neither; a losing concurrent writer leaves no stale .bak.
      const rev = ds.transaction((tx) => {
        const current = tx.findOne(COLLECTION, { path: primary });
        if (!matchesRev(current, body.revToMatch)) return null;
        const previousBackup = tx.findOne(COLLECTION, { path: backup });
        writeFile(tx, backup, body.dataStr, previousBackup);
        return writeFile(tx, primary, body.dataStr, current);
      });
      return rev === null ? fail('REVISION_MISMATCH', 409) : reply({ rev });
    }

    const path = url.searchParams.get('path');
    if (!validPath(path)) return fail('INVALID_PATH', 400);
    const lookup = () => ds.findOne(COLLECTION, { path });

    if (request.method === 'GET' || request.method === 'HEAD') {
      const doc = lookup();
      if (!doc || doc.deleted) return fail('NOT_FOUND', 404);
      if (request.method === 'HEAD')
        return new Response(null, {
          status: 200,
          headers: { ...noCache, 'X-Sync-Revision': String(doc.revision) },
        });
      return reply({ rev: String(doc.revision), dataStr: doc.dataStr });
    }

    // The comparison and mutation MUST happen in the same Holm DS transaction.
    // No awaits or calls to KV/S3/network inside it. This prevents lost updates.
    if (request.method === 'DELETE') {
      const rev = request.headers.get('X-Sync-Revision');
      if (!rev || !/^[1-9][0-9]*$/.test(rev)) return fail('REVISION_REQUIRED', 400);
      const result = ds.transaction((tx) => {
        const doc = tx.findOne(COLLECTION, { path });
        if (!doc || doc.deleted) return 'NOT_FOUND';
        if (String(doc.revision) !== rev) return 'REVISION_MISMATCH';
        tx.update(
          COLLECTION,
          { id: doc.id },
          { $set: { deleted: true, dataStr: '', revision: doc.revision + 1 } },
        );
        return 'OK';
      });
      return result === 'OK'
        ? reply({ ok: true })
        : fail(result, result === 'NOT_FOUND' ? 404 : 409);
    }

    const { body, error } = await readUpload(request);
    if (error) return error;
    if (
      !body ||
      typeof body !== 'object' ||
      typeof body.dataStr !== 'string' ||
      !validRev(body.revToMatch) ||
      (body.force !== undefined && typeof body.force !== 'boolean')
    ) {
      return fail('INVALID_REQUEST', 400);
    }
    if (body.force && !forceSafePath(path))
      return fail('FORCE_OVERWRITE_UNSUPPORTED', 409);
    if (!encryptedFile(body.dataStr)) return fail('ENCRYPTION_REQUIRED', 400);
    const result = ds.transaction((tx) => {
      const doc = tx.findOne(COLLECTION, { path });
      if (!body.force && !matchesRev(doc, body.revToMatch)) return null;
      return writeFile(tx, path, body.dataStr, doc);
    });
    return result === null ? fail('REVISION_MISMATCH', 409) : reply({ rev: result });
  },
};
