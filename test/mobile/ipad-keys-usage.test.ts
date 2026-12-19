import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WebServer } from '../../src/web/server.js';
import { createTestServer, stopTestServer } from './helpers/server.js';
import { closeAllBrowsers, getBrowser } from './helpers/browser.js';
import { setupViewportMock, showKeyboardViaMock, hideKeyboardViaMock } from './helpers/keyboard-sim.js';

let server: WebServer;
let url: string;
beforeAll(async () => {
  server = await createTestServer();
  url = 'http://localhost:' + server.boundPort;
});
afterAll(async () => {
  await closeAllBrowsers();
  await stopTestServer(server);
});

it('keeps terminal controls in view with floating, docked and dismissed iPad keyboards', async () => {
  const page = await (
    await getBrowser()
  ).newPage({
    viewport: { width: 820, height: 1180 },
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1',
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(5000);
  await setupViewportMock(page);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.ipad-keys', { state: 'attached' });
  await page.evaluate(`{
    document.querySelector('#welcomeOverlay').classList.remove('visible');
    window.keys = [];
    KeyboardAccessoryBar.sendNavKey = k => window.keys.push(k);
    app.sendEnterKey = () => window.keys.push('enter');
  }`);
  const bar = page.locator('.ipad-keys');
  async function checkLayout() {
    await bar.waitFor({ state: 'visible' });
    await expect
      .poll(() =>
        bar.evaluate((node) => {
          const row = node.getBoundingClientRect();
          const terminal = document.querySelector('#terminalContainer')!.getBoundingClientRect();
          return row.bottom <= visualViewport!.height + 1 && row.top >= terminal.bottom - 1 && terminal.height > 100;
        })
      )
      .toBe(true);
  }
  await checkLayout();
  await bar.locator('[data-action="arrow-left"]').tap();
  await bar.locator('[data-action="enter"]').tap();
  expect(await page.evaluate('window.keys')).toEqual(['\x1b[D', 'enter']);
  await page.setViewportSize({ width: 1180, height: 820 });
  await checkLayout();
  expect(await showKeyboardViaMock(page, 330)).toBe(true);
  await checkLayout();
  expect(await hideKeyboardViaMock(page)).toBe(true);
  await checkLayout();
  await page.setViewportSize({ width: 620, height: 820 });
  await checkLayout();
  await page.setViewportSize({ width: 390, height: 820 });
  await checkLayout();
  expect(await showKeyboardViaMock(page, 320)).toBe(true);
  await checkLayout();
  await page.close();
});

it('matches context and live account usage to the open chat and omits expired limits', async () => {
  const page = await (
    await getBrowser()
  ).newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        Object.assign(window, { events: this });
      }
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/sessions', (route) =>
    route.fulfill({ json: ['claude', 'codex'].map((mode) => ({ id: mode, mode, pid: 123 })) })
  );
  await page.route('**/api/**/screen', (route) =>
    route.fulfill({ json: { text: '', contextReport: { tokens: 62013, windowSize: 200000 } } })
  );
  let tokens = 187200;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/**/last-response*', async (route) => {
    if (route.request().url().includes('/claude/')) await delayed;
    await route.fulfill({ json: { messages: [], contextReport: { tokens, windowSize: 260000 } } });
  });
  await page.goto(url + '/m/#/s/claude', { waitUntil: 'domcontentloaded' });
  const meters = page.locator('#usage strong');
  await expect.poll(() => meters.allTextContents()).toEqual(['62k/200k']);
  await page.evaluate(`window.events.dispatchEvent(new MessageEvent('init', {data: JSON.stringify({planUsage: {
    fiveHour: {usedPercentage: 0}, sevenDay: {usedPercentage: 80, resetAt: 1}, codex: {sevenDay: {usedPercentage: 95, resetAt: Date.now() + 60000}}
  }})}))`);
  await expect.poll(() => meters.allTextContents()).toEqual(['62k/200k', '0%']);
  await page.evaluate(() => (location.hash = '#/s/codex'));
  await expect.poll(() => meters.allTextContents()).toEqual(['187k/260k', '95%']);
  release();
  await expect
    .poll(() =>
      page.locator('#usage').evaluate((bar) => ({
        overflow: bar.scrollWidth - bar.clientWidth,
        // Inside the title column, left of the header buttons.
        clear: bar.getBoundingClientRect().right <= document.getElementById('moreBtn')!.getBoundingClientRect().left,
      }))
    )
    .toEqual({ overflow: 0, clear: true });
  await page.click('#usage');
  expect(await page.textContent('#actBody')).toContain('187,200 / 260,000 tokens');
  expect(await page.textContent('#actBody')).toContain('Resets');
  await page.getByText('Done', { exact: true }).click();
  await page.evaluate(
    `window.events.dispatchEvent(new MessageEvent('session:statusTelemetry', {data: '{"codex":{"fiveHour":{"usedPercentage":42}}}'}))`
  );
  expect(await meters.allTextContents()).toEqual(['187k/260k', '42%']);
  tokens = 188211;
  await page.evaluate(`window.events.dispatchEvent(new MessageEvent('session:idle', {data: '{"id":"codex"}'}))`);
  await expect.poll(() => meters.allTextContents()).toEqual(['188k/260k', '42%']);
  await page.close();
});
