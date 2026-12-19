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

it('writes dictated words into the draft of the chat they were spoken into', async () => {
  const page = await (await getBrowser()).newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ json: ['one', 'two'].map((id) => ({ id, name: id, mode: 'claude', pid: 123 })) })
  );
  await page.route('**/api/events*', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/**/screen', (route) => route.fulfill({ json: { text: '' } }));
  await page.route('**/api/**/last-response*', (route) => route.fulfill({ json: { messages: [] } }));
  await page.route('**/api/voice/status', (route) => route.fulfill({ json: { data: { available: true } } }));
  await page.goto(`http://localhost:${server.boundPort}/m/#/s/one`, { waitUntil: 'domcontentloaded' });
  await page.locator('#micBtn').waitFor();
  // A pause to think must not end the recording.
  expect(await page.evaluate('VoiceInput.getSilenceTimeoutMs(ClaudeVoiceProvider.SILENCE_MS)')).toBe(60_000);
  // Stand in for the microphone and the transcription socket.
  await page.evaluate(`
    ClaudeVoiceProvider.start = (opts) => { window.voice = opts; };
    ClaudeVoiceProvider.stop = () => { window.voice.onResult('for me', true); window.voice.onEnd(); };
  `);
  const input = page.locator('#input');
  await input.fill('Please');
  await page.click('#micBtn');
  await page.evaluate(`window.voice.onResult('chek', false)`);
  expect(await input.inputValue()).toBe('Please chek');
  await page.evaluate(`window.voice.onResult('check this', true)`);
  expect(await input.inputValue()).toBe('Please check this');
  expect(await page.isDisabled('#sendBtn')).toBe(true);
  await page.click('#micBtn');
  expect(await input.inputValue()).toBe('Please check this for me');
  expect(await page.isEnabled('#sendBtn')).toBe(true);

  await page.click('#micBtn');
  await page.evaluate(`window.voice.onResult('and that', false)`);
  await page.evaluate(() => (location.hash = '#/s/two'));
  await expect.poll(() => input.inputValue()).toBe('');
  expect(await page.getAttribute('#micBtn', 'aria-pressed')).toBe('false');
  await page.evaluate(() => (location.hash = '#/s/one'));
  await expect.poll(() => input.inputValue()).toBe('Please check this for me and that');
  await page.close();
});
