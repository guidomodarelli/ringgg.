import { test, expect, type Page } from '@playwright/test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import type webpush from 'web-push';
import { initialize, type Database } from '../../src/server/database';
import { snapshot } from '../../src/server/doorbell';
import { findOwnDevice, renewSubscription, saveDevice } from '../../src/server/push';
import { resolveHomeAccess } from '../../src/server/residents';
import { AppError } from '../../src/server/errors';
import { PUSH, PUSH_ENDPOINT_MEMORY } from '../../src/constants/push';
import { bundleFixture } from './support/bundle-fixture';
import { FIXTURE_HOME, apiPath, dashboardInitial } from './support/dashboard-initial';
import { readText } from './support/read-text';
import { testDatabase } from '../support/test-database';
import { pushSubscription } from '../support/push-subscription';

const OWNER = { id: 'resync-owner', email: 'guido@example.com', name: 'Guido', emailVerified: true };
const SETTINGS = { bootstrapEmails: [OWNER.email] };
/** The subscription the server stored for this browser, and the one the browser replaced it with silently. */
const STORED = pushSubscription('windows-before');
const CURRENT = pushSubscription('windows-now');
/** A page of the same origin that is not the dashboard, to seed this browser's storage before it loads. */
const BLANK_PATH = '/blank';

interface ResyncFixture { database: Database; origin: string; renewals: number; close: () => Promise<void> }

interface ResyncOptions {
  /** Another tab of this browser renews the subscription just before this tab's renewal reaches the server. */
  anotherTabRenewsFirst?: boolean;
  /** Another tab renews the subscription right after this tab's first status check answered. */
  anotherTabRenewsAfterFirstCheck?: boolean;
}

/**
 * Real Dashboard, HTTP transport and PostgreSQL behind the same operations as `/api/device-status` and
 * `/api/renew-subscription`; only the auth client, the Next router and the browser's push APIs are stubbed.
 */
async function startResyncFixture({ anotherTabRenewsFirst = false, anotherTabRenewsAfterFirstCheck = false }: ResyncOptions = {}): Promise<ResyncFixture> {
  const postgres = new PGlite();
  const database = testDatabase(postgres);
  await initialize(database);
  await saveDevice(database, { homeId: FIXTURE_HOME, name: 'Windows de Guido', subscription: STORED }, OWNER, SETTINGS);
  const { deviceId: silentId } = await saveDevice(database, { homeId: FIXTURE_HOME, name: 'Android de Juliana', subscription: pushSubscription('silent-android') }, OWNER, SETTINGS);
  // Four rings the provider accepted for the Android long ago, none confirmed by it.
  for (let index = 0; index < 4; index += 1) {
    const visitId = crypto.randomUUID();
    await database.query(`INSERT INTO visits (id, message, home_id) VALUES ($1, '', $2)`, [visitId, FIXTURE_HOME]);
    await database.query(`INSERT INTO visit_deliveries (visit_id, device_id, kind, outcome, status, sent_at) VALUES ($1, $2, 'ring', 'accepted', 201, NOW() - $3 * INTERVAL '1 second')`, [visitId, silentId, PUSH.unconfirmed.graceSeconds * 10]);
  }
  const bundled = await bundleFixture('tests/fixtures/dashboard-entry.tsx', { development: true, stubAuthClient: true });
  const css = readFileSync('src/app/globals.css', 'utf8');
  const fixture = { renewals: 0, otherTabRenewed: false };
  async function answerApi(request: IncomingMessage, path: string) {
    if (path === 'dashboard') return snapshot(database, FIXTURE_HOME);
    if (path === 'device-status') {
      const input = JSON.parse(await readText(request)) as { home: number; endpoint: string };
      const status = await findOwnDevice(database, input.endpoint, await resolveHomeAccess(database, OWNER, input.home, SETTINGS));
      if (anotherTabRenewsAfterFirstCheck && !fixture.otherTabRenewed) {
        fixture.otherTabRenewed = true;
        await renewSubscription(database, OWNER, CURRENT, STORED.endpoint);
      }
      return status;
    }
    if (path === 'renew-subscription') {
      fixture.renewals += 1;
      const input = JSON.parse(await readText(request)) as { subscription: webpush.PushSubscription; previousEndpoint: string };
      if (anotherTabRenewsFirst) await renewSubscription(database, OWNER, input.subscription, input.previousEndpoint);
      return renewSubscription(database, OWNER, input.subscription, input.previousEndpoint);
    }
    return null;
  }
  async function answer(request: IncomingMessage, response: ServerResponse) {
    const url = request.url || '/';
    if (url === '/bundle.js') { response.end(bundled); return; }
    if (url === BLANK_PATH) { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><title>blank</title>'); return; }
    if (url.startsWith('/api/')) {
      response.setHeader('Content-Type', 'application/json');
      try {
        const result = await answerApi(request, apiPath(url));
        if (result === null) response.statusCode = 404;
        response.end(JSON.stringify(result ?? {}));
      } catch (error) { response.statusCode = error instanceof AppError ? error.status : 500; response.end(JSON.stringify({ error: error instanceof AppError ? error.message : 'No se pudo completar la prueba.' })); }
      return;
    }
    if (url === '/sw.js') { response.statusCode = 404; response.end(''); return; }
    const initial = await dashboardInitial(database);
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><html lang="es"><meta charset="utf-8"><style>${css}</style><body><div id="root"></div><script>window.__INITIAL__=${JSON.stringify(initial)}</script><script src="/bundle.js"></script></body></html>`);
  }
  const server = createServer((request, response) => { void answer(request, response); });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Subscription resync test server did not expose a port');
  return Object.assign(fixture, {
    database, origin: `http://127.0.0.1:${address.port}`,
    close: async () => { await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done())); await postgres.close(); },
  });
}

/** Notifications granted, and the browser's current subscription is `subscription`. */
async function stubBrowserPush(page: Page, subscription: webpush.PushSubscription) {
  await page.addInitScript((current) => {
    Object.defineProperty(window, 'Notification', { value: { permission: 'granted', requestPermission: async () => 'granted' } });
    Object.defineProperty(window, 'PushManager', { value: function PushManager() {} });
    const browserSubscription = { endpoint: current.endpoint, toJSON: () => current };
    const registration = { pushManager: { getSubscription: async () => browserSubscription } };
    Object.defineProperty(navigator, 'serviceWorker', { value: { register: async () => registration, ready: Promise.resolve(registration), addEventListener() {}, removeEventListener() {} } });
  }, subscription);
}

const storedEndpoints = async (database: Database) => (await database.query<{ endpoint: string }>('SELECT endpoint FROM devices ORDER BY endpoint')).rows.map((row) => row.endpoint);

test('si el navegador cambió su suscripción sin avisar, el panel la vuelve a registrar en el mismo dispositivo', async ({ page }) => {
  const fixture = await startResyncFixture();
  try {
    await stubBrowserPush(page, CURRENT);
    // This browser registered the old subscription before: the worker or the panel remembered it.
    await page.goto(`${fixture.origin}${BLANK_PATH}`);
    await page.evaluate(async ({ memory, endpoint }) => { await (await caches.open(memory.cacheName)).put(memory.key, new Response(endpoint)); }, { memory: PUSH_ENDPOINT_MEMORY, endpoint: STORED.endpoint });
    await page.goto(`${fixture.origin}/?home=${FIXTURE_HOME}&view=devices`);
    const thisDevice = page.locator('.device-row', { hasText: 'Windows de Guido' });
    await expect(thisDevice.getByText('Este dispositivo')).toBeVisible();
    // Connected again without asking: no activation prompt, same device and name, new subscription.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(fixture.renewals).toBe(1);
    expect(await storedEndpoints(fixture.database)).not.toContain(STORED.endpoint);
    expect(await storedEndpoints(fixture.database)).toContain(CURRENT.endpoint);
    const remembered = await page.evaluate(async (memory) => (await (await caches.open(memory.cacheName)).match(memory.key))?.text(), PUSH_ENDPOINT_MEMORY);
    expect(remembered).toBe(CURRENT.endpoint);
    // A device that stopped confirming the notices the provider accepted is flagged.
    const silent = page.locator('.device-row', { hasText: 'Android de Juliana' });
    await expect(silent).toContainText('Le enviamos 4 avisos y no confirmó ninguno. Enviale una prueba; si no le llega, eliminalo y volvé a conectarlo desde ese dispositivo.');
  } finally {
    await fixture.close();
  }
});

test('si otra pestaña renovó la suscripción primero, esta pestaña igual queda conectada sin pedir activar', async ({ page }) => {
  const fixture = await startResyncFixture({ anotherTabRenewsFirst: true });
  try {
    await stubBrowserPush(page, CURRENT);
    await page.goto(`${fixture.origin}${BLANK_PATH}`);
    await page.evaluate(async ({ memory, endpoint }) => { await (await caches.open(memory.cacheName)).put(memory.key, new Response(endpoint)); }, { memory: PUSH_ENDPOINT_MEMORY, endpoint: STORED.endpoint });
    await page.goto(`${fixture.origin}/?home=${FIXTURE_HOME}&view=devices`);
    await expect(page.locator('.device-row', { hasText: 'Windows de Guido' }).getByText('Este dispositivo')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const remembered = await page.evaluate(async (memory) => (await (await caches.open(memory.cacheName)).match(memory.key))?.text(), PUSH_ENDPOINT_MEMORY);
    expect(remembered).toBe(CURRENT.endpoint);
  } finally {
    await fixture.close();
  }
});

test('si otra pestaña renovó la suscripción después de la primera consulta y ya la recordó, esta pestaña vuelve a consultar y queda conectada', async ({ page }) => {
  const fixture = await startResyncFixture({ anotherTabRenewsAfterFirstCheck: true });
  try {
    await stubBrowserPush(page, CURRENT);
    // The other tab already remembered the current endpoint when this one reads it.
    await page.goto(`${fixture.origin}${BLANK_PATH}`);
    await page.evaluate(async ({ memory, endpoint }) => { await (await caches.open(memory.cacheName)).put(memory.key, new Response(endpoint)); }, { memory: PUSH_ENDPOINT_MEMORY, endpoint: CURRENT.endpoint });
    await page.goto(`${fixture.origin}/?home=${FIXTURE_HOME}&view=devices`);
    await expect(page.locator('.device-row', { hasText: 'Windows de Guido' }).getByText('Este dispositivo')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(fixture.renewals).toBe(0);
  } finally {
    await fixture.close();
  }
});

test('sin una suscripción anterior recordada, el panel no intenta renovar y ofrece activar las notificaciones', async ({ page }) => {
  const fixture = await startResyncFixture();
  try {
    await stubBrowserPush(page, CURRENT);
    await page.goto(`${fixture.origin}/?home=${FIXTURE_HOME}&view=devices`);
    await expect(page.getByRole('dialog', { name: 'Que no se te escape ninguna visita.' })).toBeVisible();
    expect(fixture.renewals).toBe(0);
    expect(await storedEndpoints(fixture.database)).toContain(STORED.endpoint);
  } finally {
    await fixture.close();
  }
});
