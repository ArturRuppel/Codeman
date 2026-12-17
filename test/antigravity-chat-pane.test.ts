import { describe, expect, it } from 'vitest';
import { acceptsAntigravityChatPrompt, readAntigravityChatComposer } from '../src/utils/antigravity-chat-pane.js';

const rule = '─'.repeat(62);
const model = '\x1b[2mGemini 4 Neon · high';
const pane = (lines: string[], hint: string, above = '', below = '') =>
  [above, rule, ...lines, rule, hint + '   ' + model, below, '', ''].join('\n');

describe('Antigravity chat composer proof', () => {
  it('distinguishes an empty composer from an exact staged draft', () => {
    expect(readAntigravityChatComposer(pane(['>'], '? for shortcuts'))).toMatchObject({
      text: '', idle: true, width: 62,
    });
    expect(readAntigravityChatComposer(pane(['> Reply with mango.'], ''))).toMatchObject({
      text: 'Reply with mango.', idle: true, width: 62,
    });
  });
  it('handles the reset in the live tmux footer without losing the exact draft check', () => {
    const border = '\x1b[90m' + '─'.repeat(119);
    const footer = (hint: string) => hint + '\x1b[39m' + ' '.repeat(89) + model;
    const frame = (draft: string, hint: string) =>
      [border, '\x1b[94m>' + (draft ? ' ' + draft : ''), border, footer(hint), '', ''].join('\n');
    expect(readAntigravityChatComposer(frame('', '? for shortcuts'))).toMatchObject({
      text: '', idle: true, width: 119,
    });
    expect(readAntigravityChatComposer(frame('Short test message', ''))).toMatchObject({
      text: 'Short test message', idle: true, width: 119,
    });
    expect(readAntigravityChatComposer(frame('', 'esc to cancel'))).toBeNull();
    expect(readAntigravityChatComposer(frame('existing draft', '? for shortcuts'))).toBeNull();
    expect(readAntigravityChatComposer(frame('', '? for shortcuts').replace(' · ', ' '))).toBeNull();
  });
  it('does not send into busy, wrapped, obscured, or unstylized composers', () => {
    expect(readAntigravityChatComposer(pane(['>'], 'esc to cancel'))).toBeNull();
    expect(readAntigravityChatComposer(pane(['> a', '  b'], ''))).toBeNull();
    expect(readAntigravityChatComposer(pane(['> a'], '', '⣯  Generating...'))).toBeNull();
    expect(readAntigravityChatComposer(pane(['> a'], '', '', 'Run this command?'))).toBeNull();
    expect(readAntigravityChatComposer(pane(['> a'], '').replace('\x1b[2m', ''))).toBeNull();
    expect(readAntigravityChatComposer(pane(['>'], ''))).toBeNull();
    expect(readAntigravityChatComposer('Do you trust this folder?\n> Yes')).toBeNull();
  });
  it('rejects wrapped strings, multiline input, commands, pickers and controls', () => {
    for (const text of ['', ' leading', 'hello\nworld', '/help', '!pwd', 'see @file', '猫'.repeat(30), 'hi\x1b', 'hi\u200f']) {
      expect(acceptsAntigravityChatPrompt(text, 62)).toBe(false);
    }
    expect(acceptsAntigravityChatPrompt('Hello there, ça va ?', 62)).toBe(true);
  });
});
