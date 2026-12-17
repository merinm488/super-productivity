// Opt-in live Holm transport test, NOT a Super Productivity app-sync E2E.
// Requires a disposable loopback-only Holm node with the holm/ app deployed,
// and two exact-host sessions for the SAME test member. No real data.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { encrypt, decrypt } from '@sp/sync-core';

const origin = process.env.HOLM_TEST_ORIGIN;
const sessions = [process.env.HOLM_TEST_SESSION_A, process.env.HOLM_TEST_SESSION_B];
if (!origin || sessions.some((s) => !s)) {
  throw new Error(
    'Set HOLM_TEST_ORIGIN and HOLM_TEST_SESSION_A/B for the disposable node',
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
  const path = 'sync-data.json'; // Run ONLY for a fresh, disposable test member.
  const snapshot = async (page, dataStr, revToMatch) =>
    page.evaluate(
      async ({ dataStr, revToMatch }) => {
        const response = await fetch('/api/holm-sync/snapshot', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ primaryPath: 'sync-data.json', dataStr, revToMatch }),
        });
        return { status: response.status, data: await response.json() };
      },
      { dataStr, revToMatch },
    );
  const send = async (page, method, body, revision, filePath = path) =>
    page.evaluate(
      async ({ method, body, revision, path: filePath }) => {
        const response = await fetch(
          `/api/holm-sync/file?path=${encodeURIComponent(filePath)}`,
          {
            method,
            headers: {
              ...(method === 'PUT' ? { 'Content-Type': 'application/json' } : {}),
              ...(method === 'DELETE' ? { 'X-Sync-Revision': revision } : {}),
            },
            ...(method === 'PUT' ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { status: response.status, data: await response.json() };
      },
      { method, body, revision, path: filePath },
    );
  const v1 = `pf_CE3__${await encrypt(JSON.stringify({ tasks: ['first'] }), password)}`;
  const v2 = `pf_CE3__${await encrypt(JSON.stringify({ tasks: ['first', 'second'] }), password)}`;
  const v3 = `pf_CE3__${await encrypt(JSON.stringify({ tasks: ['first', 'third'] }), password)}`;
  assert.equal((await snapshot(a.page, v1, null)).status, 200);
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
    'Two isolated browsers: real SP ciphertext, racing snapshot CAS, atomic backup, reload, conditional delete PASS',
  );
  await Promise.all(pages.map(({ context }) => context.close()));
} finally {
  await browser.close();
}
