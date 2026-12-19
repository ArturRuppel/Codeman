/** Read-only, workspace-scoped snapshots of native agent histories. No pane I/O. */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ChatToolLog, type ChatToolCall } from './chat-tool-history.js';

/** The SQLite store formats `readSavedAgentHistory` speaks; a registry `savedChatStore` value. */
export type SavedChatStore = 'opencode-sqlite' | 'antigravity-sqlite';
export interface SavedAgentRequest {
  store: SavedChatStore;
  workingDir: string;
  conversationId?: string;
  toolId?: string;
  /**
   * Live-pane read: no conversationId, so resolve the conversation the pane is on from
   * the store itself. Only the opencode chat view sends this; its store names each
   * conversation's directory, so the pane's current one is the most recently updated
   * session in the working directory.
   */
  live?: true;
  liveSince?: number;
  resumeId?: string;
}
export interface SavedMessage {
  role: 'user' | 'assistant';
  text: string;
}

export function validSavedConversationId(store: SavedChatStore, id: string): boolean {
  return store === 'opencode-sqlite'
    ? /^ses_[a-zA-Z0-9_-]{1,100}$/.test(id)
    : /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

export interface OpenCodePartRow {
  role: string;
  messageId: string;
  partId: string;
  payload: string;
}
export function normalizeOpenCodeHistory(rows: Iterable<OpenCodePartRow>) {
  const messages: SavedMessage[] = [];
  const tools = new ChatToolLog();
  let activeMessageId = '';
  let activeMessageIndex = -1;
  for (const row of rows) {
    if (row.role !== 'assistant' && row.role !== 'user') continue;
    let part;
    try {
      part = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (part?.type === 'text' && !part.synthetic && !part.ignored && typeof part.text === 'string' && part.text.trim()) {
      if (activeMessageIndex >= 0 && activeMessageId === row.messageId) messages[activeMessageIndex]!.text += '\n\n' + part.text;
      else {
        activeMessageId = row.messageId;
        activeMessageIndex = messages.length;
        messages.push({ role: row.role, text: part.text });
      }
    } else if (row.role === 'assistant' && part?.type === 'tool') {
      activeMessageIndex = -1;
      const state = part.state;
      tools.start(row.partId, part.tool, state?.input, messages.length);
      if (state?.status === 'completed' || state?.status === 'error') {
        tools.finish(row.partId, state.output ?? state.error, state.status === 'error');
      }
    }
  }
  return { messages, tools: tools.result() };
}

/** Decode the small subset of the v1.5 Antigravity SQLite step wire format
 * that carries displayed prompts, replies, and tool calls/results. Ignore
 * unknown steps and deliberately do not read reasoning or config metadata. */
function protoFields(bytes: Uint8Array | undefined) {
  const fields = new Map<number, Array<Uint8Array | number>>();
  if (!bytes) return fields;
  let idx = 0;
  function varint() {
    let n = 0;
    for (let i = 0; i < 10 && idx < bytes!.length; i++) {
      const byte = bytes![idx++]!;
      n += (byte & 127) * 2 ** (i * 7);
      if (!(byte & 128)) return n;
    }
    throw new Error('incomplete step');
  }
  try {
    while (idx < bytes.length) {
      const tag = varint();
      const wire = tag & 7;
      const field = tag >>> 3;
      if (!field) throw new Error('invalid step field');
      let value: number | Uint8Array;
      if (wire === 0) value = varint();
      else {
        const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
        if (size < 0 || size > bytes.length - idx) throw new Error('invalid step length');
        value = bytes.subarray(idx, idx + size);
        idx += size;
      }
      const list = fields.get(field);
      if (list) list.push(value);
      else fields.set(field, [value]);
    }
    return fields;
  } catch {
    return new Map<number, Array<Uint8Array | number>>();
  }
}
type Proto = ReturnType<typeof protoFields>;
function data(fields: Proto, key: number): Uint8Array | undefined {
  const value = fields.get(key)?.[0];
  return value instanceof Uint8Array ? value : undefined;
}
const decoder = new TextDecoder('utf-8', { fatal: true });
function str(fields: Proto, key: number) {
  try {
    const value = data(fields, key);
    return value ? decoder.decode(value) : '';
  } catch {
    return '';
  }
}

export interface AntigravityStep {
  step_type: number;
  status: number;
  step_payload: Uint8Array | null;
  step_format: number;
  has_error?: number;
}
export function normalizeAntigravityHistory(rows: Iterable<AntigravityStep>) {
  const messages: SavedMessage[] = [];
  const tools = new ChatToolLog();
  for (const row of rows) {
    if (row.step_format !== 0 || !row.step_payload || ![14, 15, 132].includes(row.step_type)) continue;
    const step = protoFields(row.step_payload);
    if (step.get(1)?.[0] !== row.step_type) continue;
    if (row.step_type === 14) {
      const prompt = str(protoFields(data(step, 19)), 2);
      if (prompt.trim()) messages.push({ role: 'user', text: prompt });
    } else if (row.step_type === 15) {
      const response = protoFields(data(step, 20));
      const text = str(response, 8) || str(response, 1);
      if (text.trim()) messages.push({ role: 'assistant', text });
      for (const call of response.get(7) ?? []) {
        if (typeof call === 'number') continue;
        const f = protoFields(call);
        tools.start(str(f, 1), str(f, 2), str(f, 3), messages.length);
      }
    } else {
      const call = protoFields(data(protoFields(data(step, 5)), 4));
      const result = protoFields(data(protoFields(data(step, 140)), 2));
      const id = str(call, 1);
      const output = str(result, 1);
      tools.start(id, str(call, 2), str(call, 3), messages.length);
      if (row.status === 3 || row.has_error || output) {
        tools.finish(id, output, Boolean(row.has_error) || /^Command exited with code [1-9]/.test(output));
      }
    }
  }
  return { messages, tools: tools.result() };
}

interface SavedRow {
  id: string;
  title: string;
  updated?: string | number;
}
function savedResult(history: { messages: SavedMessage[]; tools: ChatToolCall[] }, toolId?: string) {
  if (toolId !== undefined) return { tool: history.tools.find((call) => call.id === toolId) ?? null };
  return {
    messages: history.messages,
    tools: history.tools.map(({ id, name, at, status }) => ({ id, name, at, status })),
    toolsSupported: true,
  };
}

export async function readSavedAgentHistory(query: SavedAgentRequest, home = homedir()) {
  const { store, conversationId, toolId } = query;
  if (conversationId && !validSavedConversationId(store, conversationId)) return null;
  const dir = resolve(query.workingDir);
  // Dynamic import: on older Node 22 builds without node:sqlite, leave the
  // existing terminal view alone instead of failing Codeman startup.
  const sqliteModule = 'node:sqlite'; // @types/node in this repo predates this builtin.
  const { DatabaseSync } = await import(sqliteModule) as {
    DatabaseSync: new (path: string, opts: { readOnly: true; timeout: number }) => {
      prepare(sql: string): {
        all(...args: string[]): unknown[];
        get(...args: string[]): unknown;
        iterate(...args: string[]): Iterable<unknown>;
      };
      close(): void;
    };
  };
  const dbPath = store === 'opencode-sqlite'
    ? join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'opencode.db')
    : join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  if (!existsSync(dbPath)) {
    // A live pane whose store is not there yet has simply said nothing.
    return query.live === true ? { messages: [], tools: [] } : conversationId ? null : { conversations: [] };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
  try {
    const entries = store === 'opencode-sqlite'
      ? db.prepare('SELECT id, title, time_updated AS updated FROM session WHERE directory = ? AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 100')
      : db.prepare("SELECT conversation_id AS id, title, last_modified_time AS updated FROM conversation_summaries WHERE coalesce(parent_conversation_id,'') = '' AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(workspace_uris) THEN workspace_uris ELSE '[]' END) WHERE value = ?) ORDER BY last_modified_time DESC LIMIT 100");
    const location = store === 'opencode-sqlite' ? dir : pathToFileURL(dir).href;
    let selectedId = conversationId;
    if (!selectedId) {
      if (query.live !== true) {
        return { conversations: (entries.all(location) as unknown as SavedRow[]).filter((r) => validSavedConversationId(store, r.id)) };
      }
      const row = db.prepare(
        'SELECT id, time_updated AS updated FROM session WHERE directory = ? AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 1'
      ).get(dir) as Pick<SavedRow, 'id' | 'updated'> | undefined;
      // Before the first prompt the newest row may belong to a previous pane.
      // An explicit resume can still name an older conversation in this workspace.
      const timestamp = Number(row?.updated);
      const updated = Number.isFinite(timestamp) ? timestamp : Date.parse(String(row?.updated));
      const liveId = query.liveSince === undefined || updated >= query.liveSince ? row?.id : query.resumeId;
      if (!liveId || !validSavedConversationId(store, liveId)) return { messages: [], tools: [] };
      selectedId = liveId;
    }
    if (store === 'opencode-sqlite') {
      const row = db.prepare('SELECT 1 FROM session WHERE id = ? AND directory = ? AND parent_id IS NULL').get(selectedId, dir);
      if (!row) return null;
      const parts = db.prepare(
        'SELECT json_extract(m.data, \'$.role\') AS role, m.id AS messageId, p.id AS partId, p.data AS payload ' +
          'FROM message m JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id WHERE m.session_id = ? ' +
          'AND length(p.data) <= 16777216 ORDER BY m.time_created, m.id, p.time_created, p.id',
      );
      return savedResult(normalizeOpenCodeHistory(parts.iterate(selectedId) as unknown as Iterable<OpenCodePartRow>), toolId);
    }
    const row = db.prepare("SELECT 1 FROM conversation_summaries WHERE conversation_id = ? AND coalesce(parent_conversation_id,'') = '' AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(workspace_uris) THEN workspace_uris ELSE '[]' END) WHERE value = ?)").get(selectedId, location);
    if (!row) return null;
    const file = join(home, '.gemini', 'antigravity-cli', 'conversations', selectedId + '.db');
    if (!existsSync(file)) return null;
    const native = new DatabaseSync(file, { readOnly: true, timeout: 500 });
    try {
      const steps = native.prepare('SELECT step_type, status, step_format, step_payload, length(error_details) AS has_error FROM steps WHERE step_type IN (14, 15, 132) AND length(step_payload) <= 16777216 ORDER BY idx');
      return savedResult(normalizeAntigravityHistory(steps.iterate() as unknown as Iterable<AntigravityStep>), toolId);
    } finally {
      native.close();
    }
  } finally {
    db.close();
  }
}
