import { describe, expect, it } from 'vitest';
import { acceptsOpenCodeChatPrompt, readOpenCodeChatComposer } from '../src/utils/opencode-chat-pane.js';

const pane = (draft: string, footer = 'tab agents   ctrl+p commands') =>
  [
    '                  ┃',
    `                  ┃  ${draft}`,
    '                  ┃',
    '                  ┃  Build · Model Provider',
    `                  ╹${'▀'.repeat(74)}`,
    `                             ${footer}`,
  ].join('\n');

describe('OpenCode chat composer proof', () => {
  it('recognizes the visible placeholder and a staged one-line prompt', () => {
    expect(readOpenCodeChatComposer(pane('\x1b[38;5;8mAsk anything… "Example"\x1b[0m'))).toMatchObject({
      text: '',
      idle: true,
      width: 74,
    });
    expect(readOpenCodeChatComposer(pane('Reply with OK'))).toMatchObject({ text: 'Reply with OK', idle: true });
  });
  it('does not claim a permission dialog or busy pane is ready', () => {
    expect(readOpenCodeChatComposer('┃ Permission required\n┃ Run this command?')).toBeNull();
    expect(readOpenCodeChatComposer(pane('', 'esc interrupt ctrl+p commands'))?.idle).toBe(false);
  });
  it('refuses strings that would wrap, invoke a command or open a popup', () => {
    for (const text of ['hello\nworld', '/help', '!pwd', 'see @file', 'a'.repeat(74), 'hello\x1b']) {
      expect(acceptsOpenCodeChatPrompt(text, 74)).toBe(false);
    }
    expect(acceptsOpenCodeChatPrompt('Hello there', 74)).toBe(true);
  });
});
