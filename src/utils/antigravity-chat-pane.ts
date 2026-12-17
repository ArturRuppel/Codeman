import { visibleWidth } from '../tui/tui-ansi.js';
import { stripAnsi } from './regex-patterns.js';

// agy 1.5.x: top rule, single prompt row, bottom rule, and dim model footer.
const RULE = /^─{24,}$/;
// tmux may emit a reset between the shortcut text and the blank columns
// when the preceding border or prompt is colored (for example SGR 39 on
// agy 1.5.32 with a truecolor terminal). Keep requiring the dim model label:
// accept only these neutral resets in the left/padding area, not new text.
const FOOTER =
  /^(\? for shortcuts)?(?:\x1b\[(?:0|39|49)m)* +(?:\x1b\[(?:0|39|49)m)*\x1b\[2m[^\x1b\r\n]+ · [^\x1b\r\n]+(?:\x1b\[0m)?$/;

export function readAntigravityChatComposer(screen: string) {
  const styled = screen.split('\n');
  const rows = styled.map((row) => stripAnsi(row).trimEnd());
  let footer = rows.length - 1;
  while (footer >= 0 && !rows[footer]) footer--;
  if (footer < 3) return null;
  const bottom = rows[footer - 1]!;
  const draft = /^>(?: (.+))?$/.exec(rows[footer - 2]!);
  const frame = FOOTER.exec(styled[footer]!.trimEnd());
  if (!frame || !draft || !RULE.test(bottom) || rows[footer - 3] !== bottom) return null;
  const text = draft[1] ?? '';
  // The keyboard hint disappears as soon as the user types. Working, dialogs,
  // wrapped prompts and panes scrolled up are not eligible for automatic Enter.
  if (Boolean(text) === Boolean(frame[1])) return null;
  const before = rows[footer - 4] ?? '';
  if (/^[⠀-⣿]  /.test(before)) return null;
  return { text, left: 0, width: bottom.length, idle: true };
}

export function acceptsAntigravityChatPrompt(text: string, width: number): boolean {
  // Slash commands, shell input and @ pickers stay in Terminal. Require one
  // visible line so that the complete staged text can be verified before Enter.
  return (
    Boolean(text) &&
    text.trim() === text &&
    !/[\p{Cc}\p{Cf}]/u.test(text) &&
    !/^[!/]/.test(text) &&
    !/(?:^|\s)@/.test(text) &&
    visibleWidth(text) <= width - 4
  );
}
