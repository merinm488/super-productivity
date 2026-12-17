// Opt-in real-app concurrent FIRST-upload test. Fresh disposable Holm node only.
// Two isolated browsers have different local tasks before either has synced.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { analyzeFirstSync } from '../tools/analyze-first-sync.mjs';
import { chromium } from 'playwright';

const origin = process.env.HOLM_TEST_ORIGIN;
const sessions = [process.env.HOLM_TEST_SESSION_A, process.env.HOLM_TEST_SESSION_B];
if (!origin || sessions.some((s) => !s))
  throw new Error('Set HOLM_TEST_ORIGIN and HOLM_TEST_SESSION_A/B');
const url = new URL(origin);
if (url.protocol !== 'http:' || !url.hostname.endsWith('.holm.localhost')) {
  throw new Error('Use a disposable HTTP .holm.localhost node');
}
const browser = await chromium.launch({
  executablePath: process.env.HOLM_TEST_CHROMIUM || undefined,
  args: ['--no-proxy-server', `--host-resolver-rules=MAP ${url.hostname} 127.0.0.1`],
});
let count = 0;
let signalBoth;
const bothReady = new Promise((resolve) => {
  signalBoth = resolve;
});
let release;
const released = new Promise((resolve) => {
  release = resolve;
});
async function pauseFirstPut() {
  count++;
  if (count === 2) signalBoth();
  await released;
}

async function openClient(session) {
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
  await page.exposeFunction('__holmFirstUploadBarrier', pauseFirstPut);
  await page.addInitScript(() => {
    const realFetch = window.fetch;
    window.fetch = async function (input, init) {
      const path = typeof input === 'string' ? input : input.url;
      const method = (
        init?.method || (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (
        window.__holmFirstUploadArmed &&
        method === 'PUT' &&
        path === '/api/holm-sync/file?path=sync-data.json'
      ) {
        await window.__holmFirstUploadBarrier();
      }
      return realFetch.apply(this, arguments);
    };
  });
  const responses = [];
  page.on('response', (r) => {
    if (r.url().includes('/api/holm-sync/')) {
      responses.push(
        `${r.request().method()} ${new URL(r.url()).searchParams.get('path') ?? 'route'} ${r.status()}`,
      );
    }
  });
  assert.equal(
    (await page.goto(origin, { waitUntil: 'domcontentloaded' }))?.status(),
    200,
  );
  await page.locator('button.sync-btn').waitFor({ state: 'visible', timeout: 30000 });
  return { context, page, responses };
}

async function prepare(client, title) {
  const { page } = client;
  const input = page.locator('add-task-bar.global .main-input');
  if (!(await input.isVisible().catch(() => false)))
    await page.locator('.tour-addBtn').click();
  await input.waitFor({ state: 'visible' });
  await input.fill(title);
  await page.locator('.e2e-add-task-submit').click();
  await page.getByText(title, { exact: true }).first().waitFor({ state: 'visible' });
  const backdrop = page.locator('.backdrop').last();
  if (await backdrop.isVisible().catch(() => false)) {
    await backdrop.click({ force: true });
    await backdrop.waitFor({ state: 'hidden' });
  }
  await page.locator('button.sync-btn').first().click();
  await page.getByRole('button', { name: /Use WebDAV, Dropbox or a folder/i }).click();
  await page.locator('formly-field-mat-select mat-select').first().click();
  await page.getByRole('option', { name: /Holm \(experimental/i }).click();
  await page.getByRole('button', { name: /Save & Enable Sync/i }).click();
  const dialog = page.locator('mat-dialog-container').last();
  await dialog
    .locator('.e2e-setup-encrypt-password')
    .fill('disposable-first-upload-password-123');
  await dialog
    .locator('.e2e-setup-encrypt-confirm-password')
    .fill('disposable-first-upload-password-123');
  return dialog;
}

const clients = [];
try {
  const [a, b] = await Promise.all(sessions.map(openClient));
  clients.push(a, b);
  const aTitle = 'Holm simultaneous first seed A';
  const bTitle = 'Holm simultaneous first seed B';
  const [aDialog, bDialog] = await Promise.all([prepare(a, aTitle), prepare(b, bTitle)]);
  await Promise.all([
    a.page.evaluate(() => {
      window.__holmFirstUploadArmed = true;
    }),
    b.page.evaluate(() => {
      window.__holmFirstUploadArmed = true;
    }),
  ]);
  const firstPut = (page) =>
    page.waitForResponse(
      (r) =>
        new URL(r.url()).searchParams.get('path') === 'sync-data.json' &&
        r.request().method() === 'PUT' &&
        [200, 409].includes(r.status()),
      { timeout: 45000 },
    );
  const aPut = firstPut(a.page);
  const bPut = firstPut(b.page);
  void aPut.catch(() => {});
  void bPut.catch(() => {});
  let timeout;
  let clicks;
  try {
    clicks = Promise.all([
      aDialog
        .getByRole('button', { name: /Encrypt & Continue/i })
        .click({ noWaitAfter: true }),
      bDialog
        .getByRole('button', { name: /Encrypt & Continue/i })
        .click({ noWaitAfter: true }),
    ]);
    void clicks.catch(() => {});
    await Promise.race([
      bothReady,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Both first uploads did not arrive')),
          30000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    release();
  }
  await clicks;
  const [ra, rb] = await Promise.all([aPut, bPut]);
  assert.deepEqual([ra.status(), rb.status()].sort(), [200, 409]);
  const loser = ra.status() === 409 ? a : b;
  const winner = loser === a ? b : a;
  const loserTitle = loser === a ? aTitle : bTitle;
  const winnerTitle = loser === a ? bTitle : aTitle;
  const readPrimary = (page) =>
    page.evaluate(async () => {
      const memberId = (await (await fetch('/api/holm-sync/session')).json()).memberId;
      const response = await fetch('/api/holm-sync/file?path=sync-data.json', {
        headers: { 'X-SP-Sync-Member': memberId },
      });
      return { status: response.status, ...(await response.json()) };
    });
  const primaryBeforeRetry = await readPrimary(winner.page);
  assert.equal(primaryBeforeRetry.status, 200);
  assert.match(primaryBeforeRetry.dataStr, /^pf_C?E\d+__/);
  await loser.page
    .getByText(loserTitle, { exact: true })
    .first()
    .waitFor({ state: 'visible' });
  await winner.page
    .getByText(winnerTitle, { exact: true })
    .first()
    .waitFor({ state: 'visible' });
  console.log(
    'Two fresh first uploads: one 200, one 409; losing local task retained PASS',
  );
  // No Keep Local/Remote: those actions replace a full dataset and may drop data.
  const read = loser.page.waitForResponse(
    (r) =>
      new URL(r.url()).searchParams.get('path') === 'sync-data.json' &&
      r.request().method() === 'GET' &&
      r.status() === 200,
    { timeout: 45000 },
  );
  void read.catch(() => {});
  await loser.page.locator('button.sync-btn').first().click({ noWaitAfter: true });
  await read;
  const sawWinningTask = await loser.page
    .getByText(winnerTitle, { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  const dialogs = await loser.page.locator('mat-dialog-container').allInnerTexts();
  console.log(
    'Losing client dialogs after safe retry:',
    dialogs.map((t) => t.slice(0, 240)),
  );
  const keptLocalTask = await loser.page
    .getByText(loserTitle, { exact: true })
    .first()
    .isVisible()
    .catch(() => false);
  console.log(
    'Losing client after retry: remote task visible =',
    sawWinningTask,
    ', own task visible =',
    keptLocalTask,
  );
  assert.ok(keptLocalTask, 'losing local task disappeared without an explicit choice');
  const primaryAfterRetry = await readPrimary(winner.page);
  assert.deepEqual(
    primaryAfterRetry,
    primaryBeforeRetry,
    'loser must not overwrite the accepted first upload',
  );
  const manualConflict = dialogs.some((text) =>
    text.includes('There is no safe automatic merge'),
  );
  assert.ok(
    manualConflict,
    'independent first histories must stop visibly; do not silently replace one',
  );
  assert.equal(
    sawWinningTask,
    false,
    'do not claim remote work was merged into local state',
  );
  const conflictDialog = loser.page.locator('mat-dialog-container').last();
  const buttons = await conflictDialog
    .locator('mat-dialog-actions button')
    .allInnerTexts();
  assert.equal(
    buttons.length,
    2,
    'Holm first conflict must only offer Cancel and Export',
  );
  assert.ok(!buttons.some((text) => /Keep local|Keep remote/i.test(text)));
  const downloadEvent = loser.page.waitForEvent('download', { timeout: 15000 });
  await conflictDialog
    .getByRole('button', { name: /Download this device's backup/i })
    .click();
  const backup = await downloadEvent;
  assert.match(backup.suggestedFilename(), /^super-productivity-holm-local-.*\.json$/);
  const backupText = await readFile(await backup.path(), 'utf8');
  assert.ok(backupText.includes(loserTitle), 'local backup must retain the losing task');
  const backupSelfCheck = analyzeFirstSync(
    JSON.parse(backupText),
    JSON.parse(backupText),
  );
  assert.equal(
    backupSelfCheck.status,
    'IDENTICAL',
    'real backup shape drifted; update triage before use',
  );
  console.log(
    'Real exported backup structural check:',
    backupSelfCheck.status,
    backupSelfCheck.reasonCodes,
  );
  assert.deepEqual(await readPrimary(winner.page), primaryBeforeRetry);
  await conflictDialog.getByRole('button', { name: /Cancel/i }).click();
  await loser.page
    .getByText(loserTitle, { exact: true })
    .first()
    .waitFor({ state: 'visible' });
  console.log(
    'First-upload conflict: local export verified, remote intact, destructive choices unavailable',
  );
  await Promise.all(clients.map(({ context }) => context.close()));
} catch (error) {
  console.error(
    'First-upload test step failed:',
    error instanceof Error ? error.message : String(error),
  );
  for (const client of clients)
    console.error('Holm status history:', client.responses.slice(-30));
  throw error;
} finally {
  release();
  await browser.close();
}
