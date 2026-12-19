import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Page } from 'playwright';
import type { WebServer } from '../../src/web/server.js';
import { createTestServer, stopTestServer } from './helpers/server.js';
import { getBrowser, closeAllBrowsers } from './helpers/browser.js';

let server: WebServer;
let page: Page;
const path = '/workspace/paste-123.png';

beforeAll(async () => {
  server = await createTestServer();
});
afterAll(async () => {
  await closeAllBrowsers();
  await stopTestServer(server);
});
beforeEach(async () => {
  page = await (
    await getBrowser()
  ).newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  page.setDefaultTimeout(5000);
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ json: ['one', 'two'].map((id) => ({ id, name: id, mode: 'claude', pid: 123 })) })
  );
  await page.route('**/api/events*', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/**/screen', (route) => route.fulfill({ json: { text: '' } }));
  await page.route('**/api/**/last-response*', (route) => route.fulfill({ json: { messages: [] } }));
  await page.goto(`http://localhost:${server.boundPort}/m/#/s/one`, { waitUntil: 'domcontentloaded' });
  await page.locator('#input').focus();
});
afterEach(async () => {
  await page?.close();
});

async function pasteImage() {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!)));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  await page.keyboard.press('Control+v');
}

it('keeps native text paste and inserts a screenshot into the unsent draft', async () => {
  const input = page.locator('#input');
  await page.evaluate(() => navigator.clipboard.writeText('Check this'));
  await page.keyboard.press('Control+v');
  expect(await input.inputValue()).toBe('Check this');
  const sent: string[] = [];
  await page.route('**/api/sessions/one/input', (route) => {
    sent.push(route.request().postDataJSON().input);
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/sessions/one/paste-image', (route) => route.fulfill({ json: { data: { path } } }));
  const upload = page.waitForRequest('**/api/sessions/one/paste-image');
  await pasteImage();
  expect((await upload).postDataBuffer()?.toString('latin1')).toContain('name="image"');
  await expect.poll(() => input.inputValue()).toBe(`Check this ${path} `);
  expect(sent).toEqual([]);
  await page.click('#sendBtn');
  await expect.poll(() => sent).toEqual([`Check this ${path}\r`]);
});

it('keeps a slow upload in the original conversation and protects edits', async () => {
  const input = page.locator('#input');
  const gate = Promise.withResolvers<void>();
  await page.route('**/api/sessions/one/paste-image', async (route) => {
    await gate.promise;
    await route.fulfill({ json: { data: { path } } });
  });
  await input.fill('Look');
  const upload = page.waitForRequest('**/api/sessions/one/paste-image');
  await pasteImage();
  await upload;
  expect(await page.isDisabled('#sendBtn')).toBe(true);
  await input.fill('Look here');
  await page.evaluate(() => (location.hash = '#/s/two'));
  await expect.poll(() => input.inputValue()).toBe('');
  await input.fill('Other chat');
  gate.resolve();
  await expect.poll(() => page.textContent('#toast')).toContain('ready');
  expect(await input.inputValue()).toBe('Other chat');
  await page.evaluate(() => (location.hash = '#/s/one'));
  await expect.poll(() => input.inputValue()).toBe(`Look here ${path} `);
});

it('shows an upload error and leaves the draft editable', async () => {
  await page.route('**/api/sessions/one/paste-image', (route) =>
    route.fulfill({ status: 400, json: { error: 'Invalid image' } })
  );
  await page.fill('#input', 'draft');
  await pasteImage();
  await expect.poll(() => page.textContent('#toast')).toContain('Invalid image');
  expect(await page.inputValue('#input')).toBe('draft');
  expect(await page.isEnabled('#sendBtn')).toBe(true);
});
