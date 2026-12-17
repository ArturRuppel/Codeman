import { stripAnsi } from './regex-patterns.js';
import { visibleWidth } from '../tui/tui-ansi.js';

export interface OpenCodeChatComposer {
  text: string;
  top: number;
  left: number;
  width: number;
  idle: boolean;
}

// OpenCode's current TUI draws a left gutter and a lower rule around the
// composer. Require the padding rows too: permission prompts can use the
// same gutter, but are not the ordinary prompt composer.
export function readOpenCodeChatComposer(screen: string): OpenCodeChatComposer | null {
  const rows = stripAnsi(screen).split('\n');
  const styledRows = screen.split('\n');
  for (let bottom = rows.length - 1; bottom >= 4; bottom--) {
    const rule = /^( *)╹(▀{8,})/.exec(rows[bottom] ?? '');
    if (!rule) continue;
    const left = rule[1]!.length;
    const width = rule[2]!.length;
    const body = (i: number) => {
      const row = rows[i] ?? '';
      if (row.slice(0, left) !== ' '.repeat(left) || row[left] !== '┃') return null;
      return row.slice(left + 1, left + width + 1).trimEnd();
    };
    const meta = body(bottom - 1);
    const paddingBelow = body(bottom - 2);
    const draft = body(bottom - 3);
    const paddingAbove = body(bottom - 4);
    if (
      !meta ||
      !/^ {2}\S+(?: +· +| {2,})\S/.test(meta) ||
      paddingBelow !== '' ||
      draft === null ||
      paddingAbove !== ''
    ) {
      continue;
    }
    const footer = rows.slice(bottom + 1, bottom + 7);
    const keys = footer.some((row) => /(?:tab +agents|ctrl\+p +commands)\b/i.test(row));
    const working = footer.some((row) => /(?:esc +interrupt|[⬝■]{8})/i.test(row));
    const text = draft.trim();
    return {
      text:
        /^Ask anything…(?: |$)/.test(text) && /\x1b\[(?:38;5;8|90)mAsk anything…/.test(styledRows[bottom - 3] ?? '')
          ? ''
          : text,
      top: bottom - 4,
      left,
      width,
      idle: keys && !working,
    };
  }
  return null;
}

export function acceptsOpenCodeChatPrompt(text: string, width: number): boolean {
  // A wrapped/pasted placeholder cannot be compared to the exact visible draft.
  // Slash commands, shell mode, and completion popups belong in Terminal.
  return (
    Boolean(text) &&
    !/[\x00-\x1f\x7f-\x9f]/.test(text) &&
    !/^[!/]/.test(text) &&
    !/(?:^|\s)[@$]\S*$/.test(text) &&
    visibleWidth(text) <= width - 8
  );
}
