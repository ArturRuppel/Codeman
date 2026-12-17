/** Transcript-only tool records. Never execute, interpret as markup, or load a file named in a call. */
export interface ChatToolCall {
  id: string;
  name: string;
  /** Number of conversation messages before this call. */
  at: number;
  status: 'pending' | 'done' | 'error';
  input: string;
  output: string;
}

const INPUT_LIMIT = 4_000;
const OUTPUT_LIMIT = 12_000;
const clip = (value: string, limit: number) => value.length > limit ? value.slice(0, limit) + '\n…' : value;

export function toolText(value: unknown, limit: number): string {
  if (typeof value === 'string') return clip(value, limit);
  if (value == null) return '';
  // Claude emits text and non-text blocks. Do not copy embedded base64 images
  // or other assets out of the transcript and into the text viewer.
  if (Array.isArray(value) && value.some((part) => typeof part?.type === 'string')) {
    return clip(value.map((part) => part?.type === 'text' && typeof part.text === 'string'
      ? clip(part.text, limit)
      : '[non-text output]').join('\n'), limit);
  }
  try {
    return clip(JSON.stringify(value, (_key, v) =>
      typeof v === 'string' ? clip(v, limit) : v, 2) ?? '', limit);
  } catch {
    return '';
  }
}

function validToolId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value);
}

export class ChatToolLog {
  private calls = new Map<string, ChatToolCall>();

  clone(): ChatToolLog {
    const copy = new ChatToolLog();
    copy.calls = new Map(this.calls);
    return copy;
  }

  start(id: unknown, name: unknown, input: unknown, at: number): void {
    if (!validToolId(id) || typeof name !== 'string' || !name.trim() || this.calls.has(id)) return;
    this.calls.set(id, { id, name: name.slice(0, 120), at, status: 'pending', input: toolText(input, INPUT_LIMIT), output: '' });
  }

  finish(id: unknown, output: unknown, isError = false): void {
    const call = validToolId(id) ? this.calls.get(id) : undefined;
    if (!call) return;
    this.calls.set(call.id, { ...call, status: isError ? 'error' : 'done', output: toolText(output, OUTPUT_LIMIT) });
  }

  result(): ChatToolCall[] {
    return Array.from(this.calls.values());
  }
}
