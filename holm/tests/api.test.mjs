import { test } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/main.js';

const ciphertext = (label) =>
  `pf_CE3__${Buffer.from(label.padEnd(48, 'x')).toString('base64')}`;

function fixture() {
  const users = new Map();
  let user = 'alice';
  let boundMember = 'alice';
  let loggedIn = true;
  const collection = () => {
    if (!users.has(user)) users.set(user, new Map());
    return users.get(user);
  };
  const ds = {
    findOne(_name, { path }) {
      return collection().get(path) ?? null;
    },
    insert(_name, doc) {
      collection().set(doc.path, { id: doc.path, ...doc });
    },
    update(_name, { id }, { $set }) {
      collection().set(id, { ...collection().get(id), ...$set });
    },
    transaction(fn) {
      return fn(ds);
    },
  };
  const env = {
    holm: {
      auth: {
        isLoggedIn: () => loggedIn,
        getMember: () => (loggedIn ? { id: user } : null),
      },
      app: { member: { ds } },
      web: { fetch: () => new Response('static') },
    },
  };
  async function call(
    method,
    path = 'sync-data.json',
    body,
    origin = 'https://example.test',
  ) {
    const headers = new Headers();
    if (boundMember) headers.set('X-SP-Sync-Member', boundMember);
    if (method === 'PUT' || method === 'DELETE') headers.set('Origin', origin);
    if (method === 'PUT') headers.set('Content-Type', 'application/json');
    if (method === 'DELETE') headers.set('X-Sync-Revision', body);
    const req = new Request(
      `https://example.test/api/holm-sync/file?path=${encodeURIComponent(path)}`,
      { method, headers, body: method === 'PUT' ? JSON.stringify(body) : undefined },
    );
    const response = await handler.fetch(req, env);
    return {
      status: response.status,
      body: method === 'HEAD' ? null : await response.json(),
      headers: response.headers,
    };
  }
  async function session() {
    const response = await handler.fetch(
      new Request('https://example.test/api/holm-sync/session'),
      env,
    );
    return { status: response.status, body: await response.json() };
  }
  async function snapshot(body, origin = 'https://example.test') {
    const headers = new Headers([
      ['Content-Type', 'application/json'],
      ['Origin', origin],
    ]);
    headers.set('X-SP-Sync-Member', boundMember);
    const request = new Request('https://example.test/api/holm-sync/snapshot', {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });
    const response = await handler.fetch(request, env);
    return { status: response.status, body: await response.json() };
  }
  return {
    call,
    session,
    snapshot,
    setUser: (id) => {
      user = id;
    },
    setBoundMember: (id) => {
      boundMember = id;
    },
    setLoggedIn: (value) => {
      loggedIn = value;
    },
  };
}

test('session probe is member-scoped and fails closed when signed out', async () => {
  const f = fixture();
  assert.deepEqual(await f.session(), { status: 200, body: { memberId: 'alice' } });
  f.setLoggedIn(false);
  assert.equal((await f.session()).status, 401);
});

test('create, conditional update, tombstone, and recreate preserve monotonic revisions', async () => {
  const { call } = fixture();
  assert.equal((await call('GET')).status, 404);
  assert.equal((await call('HEAD', '__meta_')).status, 404);
  const first = ciphertext('encrypted-1');
  const second = ciphertext('encrypted-2');
  const third = ciphertext('encrypted-3');
  assert.deepEqual(
    (await call('PUT', 'sync-data.json', { dataStr: first, revToMatch: null })).body,
    { rev: '1' },
  );
  assert.equal(
    (
      await call('PUT', 'sync-data.json', {
        dataStr: ciphertext('stale'),
        revToMatch: null,
      })
    ).status,
    409,
  );
  assert.equal((await call('HEAD')).headers.get('X-Sync-Revision'), '1');
  assert.deepEqual(
    (await call('PUT', 'sync-data.json', { dataStr: second, revToMatch: '1' })).body,
    { rev: '2' },
  );
  assert.equal((await call('DELETE', 'sync-data.json', '1')).status, 409);
  assert.deepEqual((await call('DELETE', 'sync-data.json', '2')).body, { ok: true });
  assert.equal((await call('GET')).status, 404);
  assert.deepEqual(
    (await call('PUT', 'sync-data.json', { dataStr: third, revToMatch: null })).body,
    { rev: '4' },
  );
  assert.deepEqual((await call('GET')).body, { dataStr: third, rev: '4' });
});

test('snapshot pair writes backup and primary atomically with create-only or CAS', async () => {
  const f = fixture();
  const one = ciphertext('first');
  const two = ciphertext('second');
  assert.deepEqual(
    await f.snapshot({ primaryPath: 'sync-data.json', dataStr: one, revToMatch: null }),
    { status: 200, body: { rev: '1' } },
  );
  assert.deepEqual((await f.call('GET', 'sync-data.json.bak')).body.dataStr, one);
  assert.equal(
    (await f.snapshot({ primaryPath: 'sync-data.json', dataStr: two, revToMatch: null }))
      .status,
    409,
  );
  assert.equal((await f.call('GET', 'sync-data.json.bak')).body.dataStr, one);
  assert.deepEqual(
    (await f.snapshot({ primaryPath: 'sync-data.json', dataStr: two, revToMatch: '1' }))
      .body,
    { rev: '2' },
  );
  assert.equal((await f.call('GET', 'sync-data.json.bak')).body.dataStr, two);
  assert.equal((await f.call('GET', 'sync-data.json')).body.dataStr, two);
  assert.equal(
    (await f.snapshot({ primaryPath: 'sync-ops.json', dataStr: one, revToMatch: null }))
      .status,
    200,
  );
  assert.equal(
    (
      await f.snapshot({
        primaryPath: 'sync-data.json.bak',
        dataStr: one,
        revToMatch: null,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.snapshot(
        { primaryPath: 'sync-data.json', dataStr: one, revToMatch: '2' },
        'https://evil.test',
      )
    ).status,
    403,
  );
  f.setLoggedIn(false);
  assert.equal(
    (await f.snapshot({ primaryPath: 'sync-data.json', dataStr: one, revToMatch: '2' }))
      .status,
    401,
  );
});

test('force writes are restricted to backups and generated state artifacts', async () => {
  const { call } = fixture();
  const one = ciphertext('one');
  const two = ciphertext('two');
  assert.equal(
    (await call('PUT', 'sync-data.json', { dataStr: one, revToMatch: null, force: true }))
      .status,
    409,
  );
  assert.deepEqual(
    (
      await call('PUT', 'sync-data.json.bak', {
        dataStr: one,
        revToMatch: null,
        force: true,
      })
    ).body,
    { rev: '1' },
  );
  assert.deepEqual(
    (
      await call('PUT', 'sync-data.json.bak', {
        dataStr: two,
        revToMatch: null,
        force: true,
      })
    ).body,
    { rev: '2' },
  );
  assert.deepEqual((await call('GET', 'sync-data.json.bak')).body, {
    dataStr: two,
    rev: '2',
  });
  assert.equal(
    (await call('PUT', 'sync-ops.json', { dataStr: one, revToMatch: null, force: true }))
      .status,
    409,
  );
  assert.deepEqual(
    (
      await call('PUT', 'sync-state__5__a1.json', {
        dataStr: one,
        revToMatch: null,
        force: true,
      })
    ).body,
    { rev: '1' },
  );
  assert.equal(
    (
      await call('PUT', 'sync-state__5__a1.json/other', {
        dataStr: one,
        revToMatch: null,
        force: true,
      })
    ).status,
    409,
  );
});

test('member isolation and same-origin writes', async () => {
  const f = fixture();
  await f.call('PUT', 'sync-ops.json', {
    dataStr: ciphertext('alice'),
    revToMatch: null,
  });
  f.setUser('bob');
  assert.equal((await f.call('GET', 'sync-ops.json')).status, 403);
  assert.equal(
    (
      await f.snapshot({
        primaryPath: 'sync-data.json',
        dataStr: ciphertext('bob'),
        revToMatch: null,
      })
    ).status,
    403,
  );
  f.setBoundMember('bob');
  assert.equal((await f.call('GET', 'sync-ops.json')).status, 404);
  f.setBoundMember(null);
  assert.equal((await f.call('GET', 'sync-ops.json')).status, 403);
  f.setBoundMember('bob');
  assert.equal(
    (
      await f.call(
        'PUT',
        'sync-ops.json',
        { dataStr: ciphertext('bob'), revToMatch: null },
        'https://evil.test',
      )
    ).status,
    403,
  );
  f.setLoggedIn(false);
  assert.equal((await f.call('GET', 'sync-ops.json')).status, 401);
});

test('rejects malformed paths, payloads and missing revisions', async () => {
  const { call } = fixture();
  assert.equal(
    (await call('PUT', '../other', { dataStr: 'x', revToMatch: null })).status,
    400,
  );
  assert.equal(
    (await call('PUT', 'good.json', { dataStr: ciphertext('x'), revToMatch: '0' }))
      .status,
    400,
  );
  assert.equal(
    (await call('PUT', 'good.json', { dataStr: 'pf_3__plaintext', revToMatch: null }))
      .body.error,
    'ENCRYPTION_REQUIRED',
  );
  assert.equal(
    (
      await call('PUT', 'good.json', {
        dataStr: ciphertext('x').repeat(10_000),
        revToMatch: null,
      })
    ).status,
    413,
  );
  assert.equal((await call('DELETE', 'good.json', '0')).status, 400);
});
