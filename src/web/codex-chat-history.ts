import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { codexMessageFromLine, isCodexInjectedContext } from '../codex-rollout-format.js';
import { LRUMap } from '../utils/lru-map.js';
import { ChatToolLog, type ChatToolCall } from './chat-tool-history.js';

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
}
interface CodexChatHistory {
  messages: ChatMessage[];
  tools: ChatToolCall[];
  contextReport?: { tokens: number; windowSize: number };
}
const cache = new LRUMap<string, { signature: string; history: Promise<CodexChatHistory> }>({ maxSize: 8 });

/** Read only the rollout whose identity has already been resolved for this pane. */
export async function readCodexChatHistory(path: string): Promise<CodexChatHistory> {
  const snapshot = await stat(path);
  if (!snapshot.isFile() || !snapshot.size) return { messages: [], tools: [] };
  const signature = [snapshot.dev, snapshot.ino, snapshot.size, snapshot.mtimeMs].join(':');
  const existing = cache.get(path);
  if (existing?.signature === signature) return existing.history;
  const history = parseCodexChatHistory(path, snapshot.size);
  cache.set(path, { signature, history });
  try {
    return await history;
  } catch (error) {
    if (cache.get(path)?.history === history) cache.delete(path);
    throw error;
  }
}

async function parseCodexChatHistory(path: string, size: number): Promise<CodexChatHistory> {
  const messages: Array<ChatMessage & { replay?: boolean; fallbackAssistant?: boolean }> = [];
  const eventUsers = new Map<string, number>();
  let contextReport: CodexChatHistory['contextReport'];
  let sawAssistantResponse = false;
  const calls = new ChatToolLog();
  const stream = createReadStream(path, { end: size - 1 });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const payload = entry?.payload;
      // Only the latest request measures context. Lifetime usage includes previous turns.
      if (entry?.type === 'compacted') contextReport = undefined;
      if (entry?.type === 'event_msg' && payload?.type === 'token_count') {
        const used = payload.info?.last_token_usage?.total_tokens;
        const limit = payload.info?.model_context_window;
        if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(limit) && limit > 0) {
          contextReport = { tokens: used, windowSize: limit };
        }
        continue;
      }
      if (entry?.type === 'response_item') {
        const type = payload?.type;
        if (type === 'function_call' || type === 'custom_tool_call') {
          const qualifiedName = typeof payload.namespace === 'string' && payload.namespace && typeof payload.name === 'string'
            ? payload.namespace.replace(/\.$/, '') + '.' + payload.name : payload.name;
          calls.start(payload.call_id, qualifiedName, payload.arguments ?? payload.input, messages.length);
        } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
          calls.finish(payload.call_id, payload.output, payload.is_error === true);
        }
      }
      const msg = codexMessageFromLine(entry);
      if (msg?.role === 'assistant') {
        const assistant = { role: msg.role, text: msg.text, timestamp: entry.timestamp };
        if (msg.shape === 'response') sawAssistantResponse = true;
        messages.push({ ...assistant, fallbackAssistant: msg.shape !== 'response' });
        continue;
      }

      const raw = msg?.role === 'user' ? msg.text.trim() : '';
      const replay = msg?.shape === 'response';
      const imageCount = entry?.type === 'event_msg' && payload?.type === 'user_message'
        ? (Array.isArray(payload.images) ? payload.images.length : 0) +
          (Array.isArray(payload.local_images) ? payload.local_images.length : 0) : 0;
      if (!raw && !imageCount || replay && isCodexInjectedContext(raw)) continue;
      if (raw && !replay) eventUsers.set(raw, (eventUsers.get(raw) ?? 0) + 1);
      const text = imageCount ? [raw, '*[image ×' + imageCount + ']*'].filter(Boolean).join('\n\n') : raw;
      messages.push({ role: 'user', text, timestamp: entry.timestamp, replay });
    }
  } finally {
    reader.close();
    stream.destroy();
  }

  // Map tool positions through deduplication: response_item real user prompts
  // are repeated as typed-input events in modern rollouts.
  const positions = [0];
  const result: ChatMessage[] = [];
  for (const { replay, fallbackAssistant, ...msg } of messages) {
    const n = replay ? (eventUsers.get(msg.text) ?? 0) : 0;
    if (n) eventUsers.set(msg.text, n - 1);
    else if (!fallbackAssistant || !sawAssistantResponse) result.push(msg);
    positions.push(result.length);
  }
  const tools = calls.result().map((call) => ({ ...call, at: positions[call.at] ?? 0 }));
  return { messages: result, tools, contextReport };
}
