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

async function openPage() {
  const page = await (await getBrowser()).newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const sent: Array<{ input: string; useMux?: boolean }> = [];
  const text = 'Wrote `out/report.md` and /tmp/plot.png:3, see https://example.com/a.png (e.g. nothing).';
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ json: [{ id: 'one', name: 'one', mode: 'claude', pid: 123, workingDir: '/w' }] })
  );
  await page.route('**/api/mobile/config', (route) =>
    route.fulfill({ json: { data: { chatModes: ['claude'], previewModes: [], agents: [] } } })
  );
  await page.route('**/api/events*', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/**/screen', (route) => route.fulfill({ json: { text: '' } }));
  await page.route('**/api/**/last-response*', (route) =>
    route.fulfill({ json: { messages: [{ role: 'assistant', text }] } })
  );
  await page.route('**/api/**/commands', (route) =>
    route.fulfill({ json: { data: { commands: [{ name: 'ship', kind: 'command' }] } } })
  );
  await page.route('**/api/sessions/one/input', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/file-content?*', (route) =>
    route.request().url().includes('plot.png')
      ? route.fulfill({ json: { success: false, error: 'File not found' } })
      : route.fulfill({ json: { data: { content: '# Result\n\nAll good.' } } })
  );
  await page.route('**/api/sessions/one/attachments', (route) =>
    route.fulfill({ json: { data: { attachmentId: 'a1', rawUrl: '/icon-192.png' } } })
  );
  await page.goto(`http://localhost:${server.boundPort}/m/#/s/one`, { waitUntil: 'domcontentloaded' });
  return { page, sent };
}

it('previews files named in a reply, including one outside the folder', async () => {
  const { page } = await openPage();
  const paths = page.locator('#threadInner .path');
  await expect.poll(() => paths.allTextContents()).toEqual(['out/report.md', '/tmp/plot.png:3']);

  await paths.first().click();
  await expect.poll(() => page.textContent('#actBody h1')).toBe('Result');
  await page.click('#actBody .cancel');

  await paths.nth(1).click();
  await expect.poll(() => page.getAttribute('#actBody img.file-media', 'src')).toBe('/icon-192.png');
  await page.close();
});

it('sends built-in commands and puts your own in the box', async () => {
  const { page, sent } = await openPage();
  await page.click('#cmdBtn');
  await page.click('.act:has-text("/compact")');
  await expect.poll(() => sent.map((s) => s.input)).toEqual(['/compact\r']);

  await page.click('#cmdBtn');
  await page.click('.act:has-text("/clear")');
  expect(sent).toHaveLength(1);
  await page.click('.act.danger');
  await expect.poll(() => sent.at(-1)?.input).toBe('/clear\r');

  await page.click('#cmdBtn');
  await page.click('.act:has-text("/ship")');
  expect(await page.inputValue('#input')).toBe('/ship ');
  expect(sent).toHaveLength(2);
  await page.close();
});

it('registers the notification worker for the phone page only', async () => {
  const { page } = await openPage();
  await expect
    .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration('/m/'))?.scope))
    .toBe(`http://localhost:${server.boundPort}/m/`);
  await page.close();
});
