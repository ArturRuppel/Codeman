import { describe, expect, it } from 'vitest';
import { parseChatPanePreview } from '../src/web/response-viewer-transcript.js';

describe('read-only chat pane previews', () => {
  it('separates OpenCode turns and never exposes the unsent composer', () => {
    const pane = `
      ┃  Tell me what changed
      ┃  in the tests.

      The tests now cover the new path.

      ┃  unsent text
      ┃  Build  Model
      ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
    `;
    expect(parseChatPanePreview(pane, 'opencode').map(({ role, text }) => [role, text])).toEqual([
      ['user', 'Tell me what changed in the tests.'],
      ['assistant', 'The tests now cover the new path.'],
    ]);
  });

  it('shows Antigravity conversation without the working indicator and composer', () => {
    const pane = `Welcome to Antigravity
────────────────────────
> What passed?
All checks passed.
⣯  Generating...
────────────────────────
>
────────────────────────
esc to cancel   Model · high`;
    expect(parseChatPanePreview(pane, 'antigravity').map(({ role, text }) => [role, text])).toEqual([
      ['user', 'What passed?'],
      ['assistant', 'All checks passed.'],
    ]);
  });

  it('does not present a menu, idle splash, or unsupported shell as a conversation', () => {
    expect(parseChatPanePreview('Run this command?\\nYes / No', 'antigravity')).toEqual([]);
    expect(parseChatPanePreview('Welcome\\n>\\n? for shortcuts', 'antigravity')).toEqual([]);
    expect(parseChatPanePreview('Permission required', 'opencode')).toEqual([]);
    expect(parseChatPanePreview('hello', 'shell')).toEqual([]);
  });
});
