// Opt-in REAL Super Productivity app-sync smoke test (v2 file format).
// Run only against a fresh, disposable loopback Holm node with the Holm web build
// deployed and two exact-host sessions for the SAME test member.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.HOLM_TEST_ORIGIN;
const sessions = [process.env.HOLM_TEST_SESSION_A, process.env.HOLM_TEST_SESSION_B];
if (!origin || sessions.some((session) => !session)) {
  throw new Error(
    'Set HOLM_TEST_ORIGIN and HOLM_TEST_SESSION_A/B for a fresh disposable node',
  );
}
const url = new URL(origin);
if (url.protocol !== 'http:' || !url.hostname.endsWith('.holm.localhost')) {
  throw new Error('This test requires a local HTTP .holm.localhost app host');
}
const sameTaskTest = process.env.HOLM_TEST_SAME_TASK === '1';
const password = 'disposable-app-sync-test-only-123456';
const browser = await chromium.launch({
  executablePath: process.env.HOLM_TEST_CHROMIUM || undefined,
  args: ['--no-proxy-server', `--host-resolver-rules=MAP ${url.hostname} 127.0.0.1`],
});

let raceArrivals = 0;
let releaseRace;
const raceReleased = new Promise((resolve) => {
  releaseRace = resolve;
});
let signalBothArrived;
const bothArrived = new Promise((resolve) => {
  signalBothArrived = resolve;
});
async function holdPrimaryPut() {
  raceArrivals++;
  if (raceArrivals === 2) signalBothArrived();
  await raceReleased;
}

async function newClient(session) {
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
  if (process.env.HOLM_TEST_RACE === '1') {
    // Intercept the page's fetch BEFORE it enters the PWA service worker.
    // Playwright route() cannot see requests already owned by that worker.
    await page.exposeFunction('__holmRaceHold', holdPrimaryPut);
    await page.addInitScript(() => {
      const realFetch = window.fetch;
      window.fetch = async function (input, init) {
        const path = typeof input === 'string' ? input : input.url;
        const method = (
          init?.method || (input instanceof Request ? input.method : 'GET')
        ).toUpperCase();
        if (
          window.__holmRaceArmed &&
          method === 'PUT' &&
          path === '/api/holm-sync/file?path=sync-data.json'
        ) {
          await window.__holmRaceHold();
        }
        return realFetch.apply(this, arguments);
      };
    });
  }
  const syncResponses = [];
  page.on('response', (response) => {
    if (response.url().includes('/api/holm-sync/')) {
      syncResponses.push(
        `${response.request().method()} ${response.url().split('/api/')[1].split('?')[0]} ${response.status()}`,
      );
    }
  });
  assert.equal(
    (await page.goto(origin, { waitUntil: 'domcontentloaded' }))?.status(),
    200,
  );
  await page.locator('button.sync-btn').waitFor({ state: 'visible', timeout: 30000 });
  return { context, page, syncResponses };
}

async function addTask(page, title) {
  const input = page.locator('add-task-bar.global .main-input');
  if (!(await input.isVisible().catch(() => false)))
    await page.locator('.tour-addBtn').click();
  await input.waitFor({ state: 'visible' });
  await input.fill(title);
  await page.locator('.e2e-add-task-submit').click();
  await page
    .getByText(title, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 20000 });
  const backdrop = page.locator('.backdrop').last();
  if (await backdrop.isVisible().catch(() => false)) {
    await backdrop.click({ force: true });
    await backdrop.waitFor({ state: 'hidden', timeout: 5000 });
  }
}

async function setupHolm(page, expectedMethod) {
  await page.locator('button.sync-btn').first().click();
  await page.getByRole('button', { name: /Use WebDAV, Dropbox or a folder/i }).click();
  await page.locator('formly-field-mat-select mat-select').first().click();
  await page.getByRole('option', { name: /Holm \(experimental/i }).click();
  await page.getByText('Advanced Config', { exact: true }).first().click();
  assert.equal(await page.getByRole('checkbox', { name: /Surgical sync/i }).count(), 0);
  await page.getByRole('button', { name: /Save & Enable Sync/i }).click();
  const encryption = page.locator('mat-dialog-container').last();
  await encryption.locator('.e2e-setup-encrypt-password').fill(password);
  await encryption.locator('.e2e-setup-encrypt-confirm-password').fill(password);
  const witnessed = page.waitForResponse(
    (r) =>
      r.url().includes('/api/holm-sync/file?') &&
      r.request().method() === expectedMethod &&
      r.status() === 200,
    { timeout: 60000 },
  );
  await encryption.getByRole('button', { name: /Encrypt & Continue/i }).click();
  await witnessed;
  await page
    .locator('mat-dialog-container')
    .first()
    .waitFor({ state: 'hidden', timeout: 15000 });
}

function taskTitle(page, title) {
  return page.locator('task-title').getByText(title, { exact: true });
}

async function editTaskTitle(page, before, after) {
  const title = taskTitle(page, before);
  await title.click();
  const editor = page.locator('task task-title textarea');
  await editor.fill(after);
  await editor.press('Tab'); // Commit the title on blur, as in the normal UI.
  await taskTitle(page, after).waitFor({ state: 'visible' });
}

function waitForPrimary(client, method) {
  const response = client.page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === '/api/holm-sync/file' &&
      new URL(r.url()).searchParams.get('path') === 'sync-data.json' &&
      r.request().method() === method &&
      r.status() === 200,
    { timeout: 45000 },
  );
  void response.catch(() => {}); // Retain the original click/reconnect error.
  return response;
}

async function syncPrimary(client, method, reconnect = false) {
  const response = waitForPrimary(client, method);
  if (reconnect) await client.context.setOffline(false);
  await client.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
  return response;
}

async function verifySameTaskTitleConflict(a, b, originalTitle) {
  const titleA = 'Holm same task older title';
  const titleB = 'Holm same task newer title';
  const taskIdFor = (client, title) =>
    client.page
      .locator('task')
      .filter({ has: taskTitle(client.page, title) })
      .getAttribute('data-task-id');
  const taskId = await taskIdFor(a, originalTitle);
  assert.ok(taskId);
  assert.equal(await taskIdFor(b, originalTitle), taskId);

  await Promise.all([a.context.setOffline(true), b.context.setOffline(true)]);
  await editTaskTitle(a.page, originalTitle, titleA);
  await editTaskTitle(b.page, originalTitle, titleB);

  // Enforce A's upload before B can read it. This is concurrent editing from
  // a shared base, not simultaneous transport PUTs with a stale revision.
  await syncPrimary(a, 'PUT', true);
  assert.equal(await taskIdFor(a, titleA), taskId);
  assert.equal(await taskIdFor(b, titleB), taskId);
  const bUpload = waitForPrimary(b, 'PUT');
  await syncPrimary(b, 'GET', true);
  await bUpload;
  const aDownload = await syncPrimary(a, 'GET');
  const encrypted = (await aDownload.json()).dataStr;
  assert.match(encrypted, /^pf_C?E\d+__/);
  assert.ok(!encrypted.includes(titleA) && !encrypted.includes(titleB));

  const assertConverged = async (client) => {
    await taskTitle(client.page, titleB).waitFor({ state: 'visible', timeout: 20000 });
    assert.equal(await taskIdFor(client, titleB), taskId);
    assert.equal(await taskTitle(client.page, titleA).count(), 0);
    assert.equal(await client.page.locator('mat-dialog-container').count(), 0);
  };
  await Promise.all([assertConverged(a), assertConverged(b)]);
  await Promise.all([a.page.reload(), b.page.reload()]);
  await Promise.all([assertConverged(a), assertConverged(b)]);
  console.log(
    'Same-task offline title conflict: newer title on both clients after reload PASS',
  );
}

let clients = [];
try {
  const [a, b] = await Promise.all(sessions.map(newClient));
  clients = [a, b];
  const todayEmpty = a.page.locator('work-view .add-more-or-finish');
  await todayEmpty
    .getByText(
      'Today shows what you plan to do today. Add a task here, or plan one from your Inbox or the Planner.',
      { exact: true },
    )
    .waitFor({ state: 'visible' });
  assert.equal(await todayEmpty.locator('img[src="assets/illu/horizon.svg"]').count(), 1);
  assert.equal(
    await todayEmpty.locator('img[src="assets/illu/horizon-dark.svg"]').count(),
    1,
  );
  await todayEmpty.getByRole('button', { name: 'Add more', exact: true }).click();

  const taskA = 'Holm seeded browser A task';
  const taskB = 'Holm follow-up browser B task';
  await addTask(a.page, taskA);
  await setupHolm(a.page, 'PUT');
  const encryptedAtRest = await a.page.evaluate(async (taskTitle) => {
    const memberId = (await (await fetch('/api/holm-sync/session')).json()).memberId;
    const response = await fetch('/api/holm-sync/file?path=sync-data.json', {
      headers: { 'X-SP-Sync-Member': memberId },
    });
    const { dataStr } = await response.json();
    return {
      status: response.status,
      encrypted: /^pf_C?E\d+__/.test(dataStr),
      containsTitle: dataStr.includes(taskTitle),
    };
  }, taskA);
  assert.deepEqual(encryptedAtRest, {
    status: 200,
    encrypted: true,
    containsTitle: false,
  });
  await setupHolm(b.page, 'GET');
  await b.page
    .getByText(taskA, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 20000 });
  const uploaded = b.page.waitForResponse(
    (r) =>
      r.url().includes('/api/holm-sync/file?') &&
      r.request().method() === 'PUT' &&
      r.status() === 200,
    { timeout: 60000 },
  );
  void uploaded.catch(() => {}); // preserve the original action failure if it throws first
  await addTask(b.page, taskB);
  await b.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
  await uploaded;
  const downloaded = a.page.waitForResponse(
    (r) =>
      r.url().includes('/api/holm-sync/file?') &&
      r.request().method() === 'GET' &&
      r.status() === 200,
    { timeout: 60000 },
  );
  await a.page.locator('button.sync-btn').first().click();
  await downloaded;
  await a.page
    .getByText(taskB, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 20000 });
  await a.page.reload();
  await a.page
    .getByText(taskA, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 20000 });
  await a.page
    .getByText(taskB, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 20000 });
  console.log('Real app v2 sync: encrypted upload, A → B, B → A and A reload PASS');

  if (process.env.HOLM_TEST_OFFLINE === '1') {
    const offlineA = 'Holm offline edit from browser A';
    const offlineB = 'Holm offline edit from browser B';
    await Promise.all([a.context.setOffline(true), b.context.setOffline(true)]);
    await addTask(a.page, offlineA);
    await addTask(b.page, offlineB);

    await a.context.setOffline(false);
    const firstWrite = a.page.waitForResponse(
      (r) =>
        r.url().includes('/api/holm-sync/file?') &&
        r.request().method() === 'PUT' &&
        r.status() === 200,
      { timeout: 45000 },
    );
    void firstWrite.catch(() => {});
    await a.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
    await firstWrite;

    const bRead = b.page.waitForResponse(
      (r) =>
        r.url().includes('/api/holm-sync/file?') &&
        r.request().method() === 'GET' &&
        r.status() === 200,
      { timeout: 45000 },
    );
    const bWrite = b.page.waitForResponse(
      (r) =>
        r.url().includes('/api/holm-sync/file?') &&
        r.request().method() === 'PUT' &&
        r.status() === 200,
      { timeout: 45000 },
    );
    void bRead.catch(() => {});
    void bWrite.catch(() => {});
    await b.context.setOffline(false);
    await b.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
    await bRead;
    await b.page
      .getByText(offlineA, { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    await bWrite;

    const aRead = a.page.waitForResponse(
      (r) =>
        r.url().includes('/api/holm-sync/file?') &&
        r.request().method() === 'GET' &&
        r.status() === 200,
      { timeout: 45000 },
    );
    void aRead.catch(() => {});
    await a.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
    await aRead;
    await a.page
      .getByText(offlineB, { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    await a.page.reload();
    for (const title of [offlineA, offlineB]) {
      await a.page
        .getByText(title, { exact: true })
        .first()
        .waitFor({ state: 'visible', timeout: 20000 });
    }
    console.log(
      'Offline disjoint edits from both browsers preserved after reconnect and reload PASS',
    );
  }

  if (process.env.HOLM_TEST_RACE === '1') {
    const raceA = 'Holm simultaneous edit A';
    const raceB = 'Holm simultaneous edit B';
    await Promise.all([a.context.setOffline(true), b.context.setOffline(true)]);
    await addTask(a.page, raceA);
    await addTask(b.page, raceB);
    await Promise.all([
      a.page.evaluate(() => {
        window.__holmRaceArmed = true;
      }),
      b.page.evaluate(() => {
        window.__holmRaceArmed = true;
      }),
    ]);
    const primaryPut = (page) =>
      page.waitForResponse(
        (r) =>
          new URL(r.url()).searchParams.get('path') === 'sync-data.json' &&
          r.request().method() === 'PUT' &&
          [200, 409].includes(r.status()),
        { timeout: 45000 },
      );
    const aPut = primaryPut(a.page);
    const bPut = primaryPut(b.page);
    void aPut.catch(() => {});
    void bPut.catch(() => {});
    let timeoutId;
    try {
      await Promise.all([a.context.setOffline(false), b.context.setOffline(false)]);
      const clicks = Promise.all([
        a.page.locator('button.sync-btn').first().click({ noWaitAfter: true }),
        b.page.locator('button.sync-btn').first().click({ noWaitAfter: true }),
      ]);
      void clicks.catch(() => {});
      await Promise.race([
        bothArrived,
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error('Two app PUTs did not reach the fetch barrier')),
            30000,
          );
        }),
      ]);
      await clicks;
    } finally {
      clearTimeout(timeoutId);
      releaseRace(); // Never strand a pending fetch after test failure.
    }
    const [responseA, responseB] = await Promise.all([aPut, bPut]);
    console.log(
      'Racing first PUT statuses:',
      responseA.status(),
      responseB.status(),
      'intercepts:',
      raceArrivals,
    );
    assert.ok(raceArrivals >= 2);
    assert.deepEqual([responseA.status(), responseB.status()].sort(), [200, 409]);
    console.log('App-level racing encrypted PUTs: one 200 and one 409 PASS');

    const loser = responseA.status() === 409 ? a : b;
    const winner = loser === a ? b : a;
    const loserTask = loser === a ? raceA : raceB;
    const winnerTask = loser === a ? raceB : raceA;
    await loser.page
      .getByText(loserTask, { exact: true })
      .first()
      .waitFor({ state: 'visible' });
    const retryRead = loser.page.waitForResponse(
      (r) =>
        new URL(r.url()).searchParams.get('path') === 'sync-data.json' &&
        r.request().method() === 'GET' &&
        r.status() === 200,
      { timeout: 45000 },
    );
    void retryRead.catch(() => {});
    await loser.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
    await retryRead;
    await loser.page
      .getByText(winnerTask, { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    await loser.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
    const winnerRead = winner.page.waitForResponse(
      (r) =>
        new URL(r.url()).searchParams.get('path') === 'sync-data.json' &&
        r.request().method() === 'GET' &&
        r.status() === 200,
      { timeout: 45000 },
    );
    void winnerRead.catch(() => {});
    await winner.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
    await winnerRead;
    await winner.page
      .getByText(loserTask, { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
    await Promise.all([a.page.reload(), b.page.reload()]);
    for (const client of [a, b]) {
      for (const title of [raceA, raceB]) {
        await client.page
          .getByText(title, { exact: true })
          .first()
          .waitFor({ state: 'visible', timeout: 20000 });
      }
    }
    console.log(
      'Losing edit survived 409; both clients converged after retries and reload PASS',
    );
  }

  if (sameTaskTest) await verifySameTaskTitleConflict(a, b, taskA);

  await Promise.all([a.context.close(), b.context.close()]);
} catch (error) {
  console.error(
    'App-sync step failed:',
    error instanceof Error ? error.message : String(error),
  );
  for (const client of clients) {
    console.error('Holm API response statuses:', client.syncResponses.slice(-35));
    console.error(
      'Open dialogs:',
      (
        await client.page
          .locator('mat-dialog-container')
          .allInnerTexts()
          .catch(() => [])
      ).map((text) => text.slice(0, 180)),
    );
  }
  throw error;
} finally {
  await browser.close();
}
