// Opt-in live Holm transport test, NOT a Super Productivity app-sync E2E.
// Requires a disposable loopback-only Holm node with the holm/ app deployed,
// two exact-host sessions for the SAME test member and one for a DIFFERENT member.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { encrypt, decrypt } from '@sp/sync-core';

const origin = process.env.HOLM_TEST_ORIGIN;
const sessions = [process.env.HOLM_TEST_SESSION_A, process.env.HOLM_TEST_SESSION_B];
const otherSession = process.env.HOLM_TEST_SESSION_OTHER;
if (!origin || sessions.some((s) => !s) || !otherSession) {
  throw new Error(
    'Set HOLM_TEST_ORIGIN, HOLM_TEST_SESSION_A/B (one member), and HOLM_TEST_SESSION_OTHER (different member)',
  );
}
const url = new URL(origin);
if (url.protocol !== 'http:' || !url.hostname.endsWith('.holm.localhost')) {
  throw new Error('This test only runs on an HTTP .holm.localhost app host');
}
const password = 'disposable-test-password-not-for-real-data';
const browser = await chromium.launch({
  executablePath: process.env.HOLM_TEST_CHROMIUM || undefined,
  args: ['--no-proxy-server', `--host-resolver-rules=MAP ${url.hostname} 127.0.0.1`],
});

try {
  const pages = await Promise.all(
    sessions.map(async (session) => {
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: 'holm_session',
          value: session,
          domain: url.hostname,
          path: '/',
          sameSite: 'Lax',
        },
      ]);
      const page = await context.newPage();
      assert.equal((await page.goto(origin))?.status(), 200);
      const me = await page.evaluate(async () => {
        const r = await fetch('/api/holm-sync/session');
        return r.ok ? (await r.json()).memberId : null;
      });
      assert.ok(me, 'missing authenticated Holm session');
      return { page, context, me };
    }),
  );
  const [a, b] = pages;
  assert.equal(a.me, b.me, 'both browsers must be the same test member');
  const boundMemberId = a.me;
  const path = 'sync-data.json'; // Run ONLY for a fresh, disposable test member.
  const snapshot = async (page, dataStr, revToMatch) =>
    page.evaluate(
      async ({ dataStr, revToMatch, boundMemberId }) => {
        const response = await fetch('/api/holm-sync/snapshot', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-SP-Sync-Member': boundMemberId,
          },
          body: JSON.stringify({ primaryPath: 'sync-data.json', dataStr, revToMatch }),
        });
        return { status: response.status, data: await response.json() };
      },
      { dataStr, revToMatch, boundMemberId },
    );
  const send = async (page, method, body, revision, filePath = path) =>
    page.evaluate(
      async ({ method, body, revision, path: filePath, boundMemberId }) => {
        const response = await fetch(
          `/api/holm-sync/file?path=${encodeURIComponent(filePath)}`,
          {
            method,
            headers: {
              'X-SP-Sync-Member': boundMemberId,
              ...(method === 'PUT' ? { 'Content-Type': 'application/json' } : {}),
              ...(method === 'DELETE' ? { 'X-Sync-Revision': revision } : {}),
            },
            ...(method === 'PUT' ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { status: response.status, data: await response.json() };
      },
      { method, body, revision, path: filePath, boundMemberId },
    );
  const v1 = `pf_CE3__${await encrypt(JSON.stringify({ tasks: ['first'] }), password)}`;
  const v2 = `pf_CE3__${await encrypt(JSON.stringify({ tasks: ['first', 'second'] }), password)}`;
  const v3 = `pf_CE3__${await encrypt(JSON.stringify({ tasks: ['first', 'third'] }), password)}`;
  const firstSnapshot = await snapshot(a.page, v1, null);
  assert.equal(firstSnapshot.status, 200, JSON.stringify(firstSnapshot.data));
  const otherContext = await browser.newContext();
  await otherContext.addCookies([
    {
      name: 'holm_session',
      value: otherSession,
      domain: url.hostname,
      path: '/',
      sameSite: 'Lax',
    },
  ]);
  const otherPage = await otherContext.newPage();
  assert.equal((await otherPage.goto(origin))?.status(), 200);
  const otherIds = await otherPage.evaluate(async (expected) => {
    const memberId = (await (await fetch('/api/holm-sync/session')).json()).memberId;
    const file = '/api/holm-sync/file?path=sync-data.json';
    const wrong = await fetch(file, { headers: { 'X-SP-Sync-Member': expected } });
    const own = await fetch(file, { headers: { 'X-SP-Sync-Member': memberId } });
    return { memberId, wrongStatus: wrong.status, ownStatus: own.status };
  }, boundMemberId);
  assert.notEqual(otherIds.memberId, boundMemberId);
  assert.equal(otherIds.wrongStatus, 403); // old cursor cannot read another member's file
  assert.equal(otherIds.ownStatus, 404); // the other member has an empty store
  await otherContext.close();
  const firstRead = await send(b.page, 'GET');
  assert.equal(firstRead.status, 200);
  assert.equal(firstRead.data.rev, '1');
  assert.deepEqual(
    JSON.parse(await decrypt(firstRead.data.dataStr.slice('pf_CE3__'.length), password)),
    { tasks: ['first'] },
  );
  // Competing snapshot commits MUST update primary+backup together or not at all.
  const raced = await Promise.all([snapshot(a.page, v2, '1'), snapshot(b.page, v3, '1')]);
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 409]);
  const winner = raced[0].status === 200 ? v2 : v3;
  const backup = await send(b.page, 'GET', undefined, undefined, 'sync-data.json.bak');
  const primary = await send(b.page, 'GET');
  assert.equal(primary.data.rev, '2');
  assert.equal(primary.data.dataStr, winner);
  assert.equal(backup.data.dataStr, winner);
  assert.equal((await snapshot(b.page, v1, '1')).status, 409);
  assert.equal(
    (await send(a.page, 'GET', undefined, undefined, 'sync-data.json.bak')).data.dataStr,
    winner,
  );
  await a.page.reload();
  const afterReload = await send(a.page, 'GET');
  assert.equal(afterReload.data.rev, '2');
  assert.deepEqual(
    JSON.parse(
      await decrypt(afterReload.data.dataStr.slice('pf_CE3__'.length), password),
    ),
    { tasks: raced[0].status === 200 ? ['first', 'second'] : ['first', 'third'] },
  );
  assert.equal((await send(a.page, 'DELETE', undefined, '2')).status, 200);
  console.log(
    'Two isolated browsers: member pinning, real SP ciphertext, racing snapshot CAS, atomic backup, reload, conditional delete PASS',
  );
  await Promise.all(pages.map(({ context }) => context.close()));
} finally {
  await browser.close();
}
