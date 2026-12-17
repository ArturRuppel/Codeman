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
