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

it('follows the reported viewport in a Home Screen app only while typing', async () => {
  const page = await (await getBrowser()).newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    // What iOS reports: short by the status bar.
    Object.defineProperty(window.visualViewport!, 'height', { get: () => 797 });
  });
  await page.goto(`http://localhost:${server.boundPort}/m/`, { waitUntil: 'domcontentloaded' });
  const height = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--app-h'));
  await page.click('#newBtn');
  await page.click('#nameInput');
  await expect.poll(height).toBe('797px');
  await page.locator('#nameInput').blur();
  await expect.poll(height).toBe('');
  await page.close();
});
