/** Opt-in ACP transport for independent, newly created agent chats. No tmux dependency. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { resolveOpenCodeDir } from '../utils/opencode-cli-resolver.js';
import { resolveAntigravityDir } from '../utils/antigravity-cli-resolver.js';
import { ChatToolLog } from './chat-tool-history.js';

type Mode = 'opencode' | 'antigravity';
type Options = { command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv };
type Message = { role: 'user' | 'assistant'; text: string };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown) => typeof value === 'string' ? value : '';
const MAX_LINE = 8 * 1024 * 1024;
const MAX_PROMPT = 32_768;

export class NativeAgentChat {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly messages: Message[] = [];
  private readonly tools = new ChatToolLog();
  private buffer = '';
  private nextId = 0;
  private sessionId = '';
  private active = false;
  private cancelling = false;
  private closed = false;
  private assistant: Message | null = null;
  private notice = '';

  constructor(options: Options) {
    this.child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, stdio: 'pipe' });
    this.child.on('error', () => this.fail('Could not launch the agent.'));
    this.child.on('exit', () => this.fail('The agent process exited.'));
    this.child.stdin.on('error', () => this.fail('Lost connection to the agent.'));
    this.child.stderr.resume(); // Diagnostics can contain credentials/workspace details; do not surface them.
    this.child.stdout.setEncoding('utf8').on('data', (data: string) => this.receive(data));
  }

  static launch(mode: Mode, cwd: string): NativeAgentChat {
    const dir = mode === 'opencode' ? resolveOpenCodeDir() : resolveAntigravityDir();
    if (!dir) throw new Error('Agent CLI not available.');
    const binary = mode === 'opencode' ? 'opencode' : 'agy';
    return new NativeAgentChat({ command: join(dir, binary), args: ['acp'], cwd });
  }

  async start(cwd: string) {
    const init = object(await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'codeman', version: '1' },
    }, 10_000));
    if (init.protocolVersion !== 1) throw new Error('Unsupported ACP version.');
    const created = object(await this.request('session/new', { cwd, mcpServers: [] }, 15_000));
    this.sessionId = text(created.sessionId);
    if (!this.sessionId) throw new Error('The agent did not create a session.');
  }

  get busy() { return this.active; }

  send(prompt: string) {
    if (!this.sessionId || this.closed || this.active || !prompt.trim() || prompt.length > MAX_PROMPT) return false;
    this.active = true;
    this.cancelling = false;
    this.notice = '';
    this.assistant = null;
    this.messages.push({ role: 'user', text: prompt });
    void this.request('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text: prompt }],
    }, 10 * 60_000).then((value) => {
      if (object(value).stopReason === 'cancelled') this.notice = 'Turn stopped.';
      else if (this.cancelling) this.notice = 'Turn ended before Stop took effect.';
    }).catch(() => {
      if (!this.closed) {
        this.fail('Agent turn did not finish cleanly. The connection was closed; check saved chats before retrying.');
      }
    }).finally(() => {
      this.active = false;
      this.cancelling = false;
      this.assistant = null;
    });
    return true;
  }

  stop() {
    if (!this.sessionId || !this.active || this.cancelling || this.closed) return false;
    this.cancelling = true;
    this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
    return !this.closed;
  }

  snapshot(toolId?: string) {
    const tools = this.tools.result();
    if (toolId !== undefined) return { tool: tools.find((entry) => entry.id === toolId) ?? null };
    return {
      messages: this.messages.map((message) => ({ ...message })),
      tools: tools.map(({ id, name, at, status }) => ({ id, name, at, status })),
      toolsSupported: true,
      busy: this.active,
      stopping: this.cancelling,
      closed: this.closed,
      notice: this.notice,
    };
  }

  close() {
    this.fail('Native chat closed.');
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.notice = reason;
    this.active = false;
    this.cancelling = false;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    this.child.stdin.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
      }, 1500);
      timer.unref();
    }
  }

  private write(packet: Json) {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify(packet) + '\n');
    } catch {
      this.fail('Lost connection to the agent.');
    }
  }

  private request(method: string, params: Json, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Agent connection closed.'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Agent did not respond.'));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private receive(data: string) {
    if (this.closed) return;
    this.buffer += data;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      if (newline > MAX_LINE) return this.fail('Agent sent a message that was too large.');
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      try {
        this.packet(object(JSON.parse(line)));
      } catch {
        // Non-protocol logs or malformed lines are not chat messages.
      }
    }
    if (this.buffer.length > MAX_LINE) this.fail('Agent sent a message that was too large.');
  }

  private packet(packet: Json) {
    if (packet.jsonrpc !== '2.0') return;
    const id = packet.id;
    if (typeof packet.method === 'string') {
      if (typeof id === 'number' || typeof id === 'string') {
        // The pilot never grants a permission and supplies no fs/terminal
        // callbacks. Deliberate user permission UI is a separate capability.
        if (packet.method === 'session/request_permission') {
          this.notice = 'Agent asked for permission; the native chat pilot did not grant it.';
          this.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
        } else {
          this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Client method unavailable' } });
        }
        return;
      }
      const params = object(packet.params);
      if (packet.method !== 'session/update' || params.sessionId !== this.sessionId || !this.active) return;
      const update = object(params.update);
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = object(update.content);
        if (content.type !== 'text' || typeof content.text !== 'string') return;
        if (!this.assistant) {
          this.assistant = { role: 'assistant', text: '' };
          this.messages.push(this.assistant);
        }
        const remaining = Math.max(0, 262_144 - this.assistant.text.length);
        this.assistant.text += content.text.slice(0, remaining);
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        this.assistant = null;
        this.tools.start(update.toolCallId, update.title, update.rawInput, this.messages.length);
        if (update.status === 'completed' || update.status === 'failed') {
          const content = Array.isArray(update.content)
            ? update.content.flatMap((part) => {
              const item = object(part);
              const body = object(item.content);
              return item.type === 'content' && body.type === 'text' && typeof body.text === 'string' ? [body.text] : [];
            }).join('\n') : '';
          this.tools.finish(update.toolCallId, update.rawOutput ?? content, update.status === 'failed');
        }
      }
      return;
    }
    if (typeof id !== 'number') return;
    const waiter = this.pending.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pending.delete(id);
    if (packet.error) waiter.reject(new Error('Agent rejected the request.'));
    else waiter.resolve(packet.result);
  }
}
