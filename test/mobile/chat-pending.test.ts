import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { createTestServer, stopTestServer } from './helpers/server.js';
import { closeAllBrowsers, getBrowser } from './helpers/browser.js';

let server: WebServer;
beforeAll(async () => {
  server = await createTestServer();
});
afterAll(async () => {
  await closeAllBrowsers();
  await stopTestServer(server);
});

it('replaces the sent placeholder when the history has no timestamps', async () => {
  const page = await (await getBrowser()).newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const messages = [{ role: 'user', text: 'Sure' }];
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ json: [{ id: 'one', name: 'one', mode: 'opencode', pid: 123 }] })
  );
  await page.route('**/api/events*', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/**/screen', (route) => route.fulfill({ json: { text: '' } }));
  await page.route('**/api/**/last-response*', (route) => route.fulfill({ json: { messages } }));
  await page.route('**/api/sessions/one/input', (route) => route.fulfill({ json: { success: true } }));
  await page.goto(`http://localhost:${server.boundPort}/m/#/s/one`, { waitUntil: 'domcontentloaded' });
  const reload = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const bubbles = page.locator('.msg.user');
  const pending = page.locator('.msg.user.pending');
  await expect.poll(() => bubbles.count()).toBe(1);

  // The same words as an earlier message must stay pending until the new copy arrives.
  await page.fill('#input', 'Sure');
  await page.click('#sendBtn');
  await expect.poll(() => pending.count()).toBe(1);
  messages.push({ role: 'assistant', text: 'One moment' });
  await reload();
  await expect.poll(() => page.textContent('#threadInner')).toContain('One moment');
  expect(await pending.count()).toBe(1);

  messages.push({ role: 'user', text: 'Sure' });
  await reload();
  await expect.poll(() => pending.count()).toBe(0);
  expect(await bubbles.count()).toBe(2);
  await page.close();
});
