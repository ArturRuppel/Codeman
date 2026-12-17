import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeAgentChat } from '../src/web/native-agent-chat.js';

const harness = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
let pending;
rl.on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const update = (update, sessionId = 'new-only') => send({ method:'session/update', params: { sessionId, update } });
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') send({ id, result: { sessionId: 'new-only' } });
  if (method === 'session/prompt') {
    if (params.sessionId !== 'new-only') process.exit(1);
    if (params.prompt[0].text === 'hold') { pending = id; return; }
    update({ sessionUpdate: 'agent_message_chunk', content: { type:'text', text:'must-not-cross-sessions' } }, 'foreign-id');
    update({ sessionUpdate: 'agent_thought_chunk', content: { type:'text', text:'must-not-show-reasoning' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'call_green', title:'Read fixture', status:'in_progress', rawInput:{path:'fixture.txt'} });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_green', status:'completed', rawOutput:'literal <tag>' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type:'text', text:params.prompt[0].text } });
    pending = id;
    send({ id: 880, method:'session/request_permission', params:{sessionId:'new-only'} });
  }
  if (id === 880) {
    if (result?.outcome?.outcome !== 'cancelled') process.exit(2);
    send({ id: pending, result: { stopReason: 'end_turn' } });
  }
  if (method === 'session/cancel') send({ id: pending, result: { stopReason: 'cancelled' } });
});
`;

describe('native agent chat', () => {
  let chat: NativeAgentChat | undefined;
  let cwd: string | undefined;
  afterEach(async () => {
    chat?.close();
    if (cwd) await rm(cwd, { force: true, recursive: true });
  });
  async function connect() {
    cwd = await mkdtemp(join(tmpdir(), 'codeman-acp-'));
    const script = join(cwd, 'fake.cjs');
    await writeFile(script, harness);
    chat = new NativeAgentChat({ command: process.execPath, args: [script], cwd });
    await chat.start(cwd);
    return chat;
  }
  it('sends multiline text, reads tool details lazily, and denies permission requests', async () => {
    const client = await connect();
    expect(client.send('line one\nline two')).toBe(true);
    await vi.waitFor(() => expect(client.busy).toBe(false));
    expect(client.snapshot()).toMatchObject({
      messages: [
        { role: 'user', text: 'line one\nline two' },
        { role: 'assistant', text: 'line one\nline two' },
      ],
      tools: [{ id: 'call_green', at: 1, status: 'done' }],
      notice: expect.stringContaining('did not grant'),
    });
    expect(JSON.stringify(client.snapshot())).not.toContain('literal');
    expect(client.snapshot('call_green')).toMatchObject({ tool: { output: 'literal <tag>' } });
  });
  it('cancels the owned turn without starting another or closing the connection', async () => {
    const client = await connect();
    expect(client.send('hold')).toBe(true);
    expect(client.send('must not queue')).toBe(false);
    expect(client.stop()).toBe(true);
    await vi.waitFor(() => expect(client.busy).toBe(false));
    expect(client.snapshot()).toMatchObject({ closed: false, notice: 'Turn stopped.', messages: [{ role: 'user', text: 'hold' }] });
  });
});
