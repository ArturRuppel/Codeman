/**
 * @fileoverview The chat accessory bar (keyboard-accessory.js, chat mode): while the
 * chat view shows on a touch-primary device, the bar swaps to a reduced set bound
 * to the chat view's message box — Esc (via the chat view's Stop route), Tab,
 * four arrows (caret) and a Newline key. Nothing touches the pane; no tap moves
 * focus off the message box. On a fine-pointer device, and while the terminal
 * shows, nothing changes: the terminal bar keeps its keys and the chat view
 * keeps hiding it.
 *
 * The real keyboard-accessory.js runs inside a JSDOM window, like the other
 * accessory-bar tests. styles.css is read as text for the visibility rule.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const accessorySource = readFileSync(resolve('src/web/public/keyboard-accessory.js'), 'utf8');
const stylesSource = readFileSync(resolve('src/web/public/styles.css'), 'utf8');

const CHAT_KEYS = ['chat-esc', 'chat-tab', 'chat-left', 'chat-up', 'chat-down', 'chat-right', 'chat-newline'];

type Bar = {
  element: HTMLElement;
  _mode: string;
  _chatButtons: string;
  _simpleButtons: string;
  _shellButtons: string;
  _extendedButtons: string;
  init(): void;
  setMode(mode: string): void;
  refreshForActiveSession(): void;
  refreshForChatView(): void;
  handleAction(action: string, btn?: unknown): void;
  handleChatAction(action: string): void;
  _resolveMode(): string;
  _isChatBarMode(): boolean;
};

function loadBar(opts: { touchPrimary?: boolean; chatShowing?: boolean } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div class="toolbar"></div></body></html>', {
    url: 'https://localhost/',
  });
  const window = dom.window;
  const app = {
    activeSessionId: 's1',
    sessions: new Map([['s1', { mode: 'claude' }]]),
    _chatViewShowing: () => opts.chatShowing ?? false,
    _chatViewTouchPrimary: () => opts.touchPrimary ?? false,
    _chatView: {
      root: window.document.createElement('section'),
      composer: window.document.createElement('form'),
      input: window.document.createElement('textarea') as HTMLTextAreaElement,
      sessionId: 's1',
    },
    _chatViewStop: vi.fn(),
    _sendInputAsync: vi.fn(),
    _enqueueInput: vi.fn(),
    _prepareExternalInput: vi.fn(),
    terminal: { focus: vi.fn() },
  };

  const factory = new Function(
    'window',
    'document',
    'Event',
    'app',
    'MobileDetection',
    'localStorage',
    `${accessorySource}\nreturn KeyboardAccessoryBar;`
  );
  const bar = factory(
    window,
    window.document,
    window.Event,
    app,
    { isTouchDevice: () => true },
    { getItem: () => null, setItem: () => {} }
  ) as Bar;
  bar.init();
  return { bar, app, document: window.document, view: app._chatView };
}

const actions = (bar: Bar) =>
  [...bar.element.querySelectorAll('.accessory-btn')].map((b) => (b as HTMLElement).dataset.action);

describe('chat accessory bar', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('resolves chat mode only when the chat view shows on a touch-primary device', () => {
    expect(loadBar({ chatShowing: true, touchPrimary: true }).bar._resolveMode()).toBe('chat');
    // Fine pointer: today's behavior — no chat bar.
    expect(loadBar({ chatShowing: true, touchPrimary: false }).bar._resolveMode()).toBe('simple');
    // Touch-primary but the terminal shows.
    expect(loadBar({ chatShowing: false, touchPrimary: true }).bar._resolveMode()).toBe('simple');
  });

  it('reduced set: exactly Esc, Tab, the four arrows and Newline — no ctrl row, no terminal-only keys', () => {
    const { bar } = loadBar({ chatShowing: true, touchPrimary: true });
    bar.refreshForChatView();
    expect(actions(bar)).toEqual(CHAT_KEYS);
    expect(bar.element.classList.contains('chat-mode')).toBe(true);
  });

  it('falls back to the terminal bar (unchanged) when the chat view hides', () => {
    const { bar, app } = loadBar({ chatShowing: true, touchPrimary: true });
    bar.refreshForChatView();
    expect(actions(bar)).toEqual(CHAT_KEYS);
    expect(bar.element.classList.contains('chat-mode')).toBe(true);
    // The chat view hides again mid-session: back to the terminal bar.
    app._chatViewShowing = () => false;
    bar.refreshForChatView();
    expect(bar._mode).toBe('simple');
    expect(bar.element.classList.contains('chat-mode')).toBe(false);
    expect(bar.element.innerHTML).not.toContain('chat-esc');
  });

  it('Tab inserts a tab character into the message box', () => {
    const { bar, view } = loadBar({ chatShowing: true, touchPrimary: true });
    view.input.value = 'ab';
    view.input.setSelectionRange(1, 2);
    bar.handleAction('chat-tab');
    expect(view.input.value).toBe('a\t');
    expect(view.input.selectionStart).toBe(2);
  });

  it('Newline inserts a newline into the message box (like Alt+Enter)', () => {
    const { bar, view } = loadBar({ chatShowing: true, touchPrimary: true });
    view.input.value = 'ab';
    view.input.setSelectionRange(2, 2);
    let inputFired = 0;
    view.input.addEventListener('input', () => {
      inputFired++;
    });
    bar.handleAction('chat-newline');
    expect(view.input.value).toBe('ab\n');
    expect(inputFired).toBe(1);
  });

  it('arrows move the caret in the message box', () => {
    const { bar, view } = loadBar({ chatShowing: true, touchPrimary: true });
    view.input.value = 'abcde';
    view.input.setSelectionRange(2, 2);
    bar.handleAction('chat-right');
    expect(view.input.selectionStart).toBe(3);
    bar.handleAction('chat-left');
    expect(view.input.selectionStart).toBe(2);
  });

  it('Up/Down move the caret one line up/down, keeping the column', () => {
    const { bar, view } = loadBar({ chatShowing: true, touchPrimary: true });
    view.input.value = 'premiere\nsecondeligne\ntroisieme';
    view.input.setSelectionRange(12, 12); // 'secondeligne', col 3
    bar.handleAction('chat-up');
    expect(view.input.selectionStart).toBe(3);
    bar.handleAction('chat-down');
    expect(view.input.selectionStart).toBe(12);
    // At the start, Up stays; at the end, Down stays.
    view.input.setSelectionRange(1, 1);
    bar.handleAction('chat-up');
    expect(view.input.selectionStart).toBe(0);
    view.input.setSelectionRange(view.input.value.length, view.input.value.length);
    bar.handleAction('chat-down');
    expect(view.input.selectionStart).toBe(view.input.value.length);
  });

  it('Esc sends Esc to the pane through the chat view Stop route, never through the terminal path', () => {
    const { bar, app, view } = loadBar({ chatShowing: true, touchPrimary: true });
    bar.handleAction('chat-esc');
    expect(app._sendInputAsync).toHaveBeenCalledWith('s1', '\x1b');
    expect(app._enqueueInput).not.toHaveBeenCalled();
    expect(app._chatViewStop).not.toHaveBeenCalled();
    expect(view.input.value).toBe('');
  });

  it('a tap on a chat key never moves focus to the terminal container', () => {
    const { bar, app, view, document } = loadBar({ chatShowing: true, touchPrimary: true });
    bar.refreshForChatView();
    document.body.appendChild(view.input);
    const btn = bar.element.querySelector('[data-action="chat-up"]') as HTMLElement;
    // The press itself: the mousedown default is cancelled, so focus cannot move.
    const down = new (bar.element.ownerDocument.defaultView as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent(
      'mousedown',
      { bubbles: true, cancelable: true }
    );
    btn.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    // The click: the keyboard belongs to the message box, not the terminal.
    const click = new (bar.element.ownerDocument.defaultView as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent(
      'click',
      { bubbles: true, cancelable: true }
    );
    btn.dispatchEvent(click);
    expect(document.activeElement).toBe(view.input);
    expect(app.terminal.focus).not.toHaveBeenCalled();
  });

  it('keeps the visibility rule scoped: a chat-mode bar stays up, the others stay hidden', () => {
    const css = stylesSource;
    expect(css).toMatch(/body\.chat-view-showing \.keyboard-accessory-bar\.visible:not\(\.chat-mode\) \{\s*display: none;\s*\}/);
    expect(css).not.toMatch(/body\.chat-view-showing \.keyboard-accessory-bar\.visible \{\s*display: none;\s*\}/);
  });
});
