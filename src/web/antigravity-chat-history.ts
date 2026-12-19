/**
 * @fileoverview The chat of a running Antigravity (`agy`) session, read from the CLI's own files.
 *
 * `agy` writes one JSONL transcript per conversation
 * (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/`) and, while it has a
 * conversation open, holds `presence/<id>.lock`. The open lock of the pane's process names the
 * conversation exactly, and follows `/clear` and `/resume`, so nothing is guessed from the folder.
 *
 * Open files are read from `/proc`, so this answers only on Linux; elsewhere the chat is empty.
 *
 * @see web/routes/session-routes.ts
 */

import { createReadStream } from 'node:fs';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { LRUMap } from '../utils/lru-map.js';
import { ChatToolLog, type ChatToolCall } from './chat-tool-history.js';

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
}

export interface AntigravityChatHistory {
  messages: ChatMessage[];
  tools: ChatToolCall[];
  /** Tokens in context at the last response; the transcript does not name the window. */
  contextReport?: { tokens: number };
}

const LOCK = /\/\.gemini\/antigravity-cli\/presence\/([0-9a-f-]{36})\.lock$/;
const MAX_PROCESSES = 16;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

const cliDir = (home: string) => join(home, '.gemini', 'antigravity-cli');

/** The pane's process and its children (a wrapper shell may sit between them). */
async function processTree(rootPid: number, proc: string): Promise<number[]> {
  const pids = [rootPid];
  for (let i = 0; i < pids.length && pids.length < MAX_PROCESSES; i++) {
    const children = await readFile(join(proc, `${pids[i]}/task/${pids[i]}/children`), 'utf-8').catch(() => '');
    pids.push(...children.split(' ').filter(Boolean).map(Number));
  }
  return pids.slice(0, MAX_PROCESSES);
}

async function heldConversations(rootPid: number, proc: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const pid of await processTree(rootPid, proc)) {
    const dir = join(proc, String(pid), 'fd');
    for (const fd of await readdir(dir).catch(() => [] as string[])) {
      const id = LOCK.exec(await readlink(join(dir, fd)).catch(() => ''))?.[1];
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

async function transcriptPath(id: string, home: string) {
  const logs = join(cliDir(home), 'brain', id, '.system_generated', 'logs');
  // The full file keeps what the short one truncates.
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const path = join(logs, name);
    const info = await stat(path).catch(() => null);
    if (info?.isFile()) return { path, info };
  }
  return null;
}

/**
 * The transcript of the conversation the pane has open: null when the process holds none (it has
 * exited, or this is not Linux), '' when the conversation has nothing written yet.
 */
export async function findAntigravityTranscript(
  panePid: number,
  opts: { home?: string; proc?: string } = {}
): Promise<string | null> {
  const home = opts.home ?? homedir();
  const ids = await heldConversations(panePid, opts.proc ?? '/proc');
  if (!ids.length) return null;
  const found = (await Promise.all(ids.map((id) => transcriptPath(id, home)))).filter((t) => t !== null);
  // Subagents hold locks too: theirs do not open with something the user typed.
  const own = [];
  for (const t of found) {
    const head = await firstLine(t.path);
    if (head.includes('"USER_EXPLICIT"')) own.push(t);
  }
  const best = (own.length ? own : found).sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)[0];
  return best?.path ?? '';
}

async function firstLine(path: string): Promise<string> {
  const stream = createReadStream(path, { end: 4095 });
  let head = '';
  for await (const chunk of stream) head += chunk;
  return head.split('\n')[0] ?? '';
}

const cache = new LRUMap<string, { signature: string; history: Promise<AntigravityChatHistory> }>({ maxSize: 8 });

export async function readAntigravityChatHistory(path: string): Promise<AntigravityChatHistory> {
  const snapshot = await stat(path);
  if (!snapshot.isFile() || !snapshot.size || snapshot.size > MAX_TRANSCRIPT_BYTES) return { messages: [], tools: [] };
  const signature = [snapshot.dev, snapshot.ino, snapshot.size, snapshot.mtimeMs].join(':');
  const existing = cache.get(path);
  if (existing?.signature === signature) return existing.history;
  const history = parse(path, snapshot.size);
  cache.set(path, { signature, history });
  try {
    return await history;
  } catch (error) {
    if (cache.get(path)?.history === history) cache.delete(path);
    throw error;
  }
}

/** What the user typed, without the context blocks `agy` appends around it. */
function userText(content: string): string {
  const request = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  return (request ? request[1]! : content).trim();
}

/** Tool arguments arrive as JSON-encoded strings inside the JSON. */
function toolInput(args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  return Object.fromEntries(
    Object.entries(args)
      .filter(([key]) => key !== 'toolSummary' && key !== 'WaitMsBeforeAsync')
      .map(([key, value]) => {
        if (typeof value !== 'string') return [key, value];
        try {
          return [key, JSON.parse(value)];
        } catch {
          return [key, value];
        }
      })
  );
}

async function parse(path: string, size: number): Promise<AntigravityChatHistory> {
  const messages: ChatMessage[] = [];
  const calls = new ChatToolLog();
  let contextReport: AntigravityChatHistory['contextReport'];
  const stream = createReadStream(path, { end: size - 1 });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const content = typeof entry?.content === 'string' ? entry.content : '';
      const timestamp = typeof entry?.created_at === 'string' ? entry.created_at : undefined;
      if (entry?.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
        const images = Array.isArray(entry.media) ? entry.media.length : 0;
        const text = [userText(content), images ? `*[image ×${images}]*` : ''].filter(Boolean).join('\n\n');
        if (text) messages.push({ role: 'user', text, timestamp });
      } else if (entry?.type === 'PLANNER_RESPONSE') {
        if (content.trim()) messages.push({ role: 'assistant', text: content, timestamp });
        const used = [entry.input_tokens, entry.cache_read_tokens, entry.output_tokens]
          .filter((n) => Number.isSafeInteger(n) && n >= 0)
          .reduce((sum: number, n: number) => sum + n, 0);
        if (used) contextReport = { tokens: used };
        // Each call's result is the record that many steps after the response that made it.
        (Array.isArray(entry.tool_calls) ? entry.tool_calls : []).forEach(
          (call: { name?: unknown; args?: unknown }, i: number) =>
            calls.start(`step-${entry.step_index + 1 + i}`, call?.name, toolInput(call?.args), messages.length)
        );
      } else if (entry?.type === 'CHECKPOINT') {
        // The conversation was compacted; the next response measures the new size.
        contextReport = undefined;
      } else if (entry?.source === 'MODEL' && entry.status !== 'RUNNING') {
        calls.finish(
          `step-${entry.step_index}`,
          content || entry.error,
          entry.status === 'ERROR' || (typeof entry.exit_code === 'number' && entry.exit_code !== 0)
        );
      }
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return { messages, tools: calls.result(), contextReport };
}
