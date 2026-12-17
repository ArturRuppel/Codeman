import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeAntigravityHistory, normalizeOpenCodeHistory, readSavedAgentHistory } from '../src/web/agent-saved-history.js';

const varint = (i: number): number[] => i < 128 ? [i] : [(i & 127) | 128, ...varint(i >>> 7)];
const v = (n: number, x: number) => Buffer.from([...varint(n * 8), ...varint(x)]);
const f = (n: number, x: string | Buffer) => {
  const b = typeof x === 'string' ? Buffer.from(x) : x;
  return Buffer.concat([Buffer.from([...varint(n * 8 + 2), ...varint(b.length)]), b]);
};
const row = (step_type: number, field: number, payload: Buffer, metadata = Buffer.alloc(0)) => ({
  step_type,
  status: 3,
  step_format: 0,
  step_payload: Buffer.concat([v(1, step_type), metadata, f(field, payload)]),
});
const agyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const calls = Buffer.concat([f(1, 'call_1'), f(2, 'read_file'), f(3, '{"Path":"notes.md"}')]);
const agy = [
  row(14, 19, f(2, 'Read these notes.')),
  row(15, 20, Buffer.concat([f(1, 'I can read this.'), f(7, calls)])),
  row(132, 140, f(2, f(1, 'Note contents.')), f(5, f(4, calls))),
  row(15, 20, Buffer.concat([f(1, 'Done.'), f(2, 'private reasoning never shown')])),
];

describe('Agent saved history', () => {
  let scratch: string | undefined;
  afterEach(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  it('decodes an Antigravity v1.5 transcript in order, not reasoning or unknown steps', () => {
    const history = normalizeAntigravityHistory([
      ...agy,
      { ...row(15, 20, f(1, 'future format')), step_format: 999 },
      { ...row(15, 20, f(1, 'truncated')), step_payload: Buffer.from([255]) },
    ]);
    expect(history.messages.map(({ role, text }) => [role, text])).toEqual([
      ['user', 'Read these notes.'],
      ['assistant', 'I can read this.'],
      ['assistant', 'Done.'],
    ]);
    expect(history.tools).toEqual([
      { id: 'call_1', name: 'read_file', input: '{"Path":"notes.md"}', output: 'Note contents.', at: 2, status: 'done' },
    ]);
  });

  it('reads OpenCode text and tool parts in order, leaving reasoning and injected text out', () => {
    const p = (role: string, messageId: string, partId: string, part: object) => ({ role, messageId, partId, payload: JSON.stringify(part) });
    const parsed = normalizeOpenCodeHistory([
      p('user', 'm1', 'p1', { type: 'text', text: 'Look at the notes.' }),
      p('user', 'm1', 'hidden', { type: 'text', text: 'injected', synthetic: true }),
      p('assistant', 'm2', 'p2', { type: 'text', text: 'Checking.' }),
      p('assistant', 'm2', 'p3', { type: 'reasoning', text: 'not shown' }),
      p('assistant', 'm2', 'p4', { type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'notes.md' }, output: 'Here are some notes.' } }),
      p('assistant', 'm2', 'p5', { type: 'text', text: 'Done.' }),
    ]);
    expect(parsed.messages.map((m) => m.text)).toEqual(['Look at the notes.', 'Checking.', 'Done.']);
    expect(parsed.tools[0]).toMatchObject({ id: 'p4', name: 'read', at: 2, status: 'done', output: 'Here are some notes.' });
  });

  it('scopes Antigravity lists and details to the exact workspace and keeps result bodies lazy', async () => {
    const module = 'node:sqlite';
    const { DatabaseSync } = await import(module);
    scratch = await mkdtemp(join(tmpdir(), 'agy-history-'));
    const workspace = join(scratch, 'work');
    const root = join(scratch, '.gemini', 'antigravity-cli');
    await mkdir(join(root, 'conversations'), { recursive: true });
    const catalog = new DatabaseSync(join(root, 'conversation_summaries.db'));
    catalog.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,last_modified_time TEXT,workspace_uris TEXT,parent_conversation_id TEXT)');
    catalog.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run(agyId, 'Test', '2026-01-01', JSON.stringify([pathToFileURL(workspace).href]), null);
    catalog.close();
    const db = new DatabaseSync(join(root, 'conversations', agyId + '.db'));
    db.exec('CREATE TABLE steps(idx INTEGER,step_type INTEGER,status INTEGER,step_format INTEGER,step_payload BLOB,error_details BLOB)');
    for (const [i, step] of agy.entries()) db.prepare('INSERT INTO steps VALUES (?,?,?,?,?,null)').run(i, step.step_type, step.status, step.step_format, step.step_payload);
    db.close();
    const query = { store: 'antigravity-sqlite' as const, workingDir: workspace };
    expect(await readSavedAgentHistory(query, scratch)).toMatchObject({ conversations: [{ id: agyId, title: 'Test' }] });
    const snapshot = await readSavedAgentHistory({ ...query, conversationId: agyId }, scratch);
    expect(snapshot).toMatchObject({ tools: [{ id: 'call_1', at: 2 }] });
    expect(JSON.stringify(snapshot)).not.toContain('Note contents.');
    expect(await readSavedAgentHistory({ ...query, conversationId: agyId, toolId: 'call_1' }, scratch))
      .toMatchObject({ tool: { output: 'Note contents.' } });
    expect(await readSavedAgentHistory({ ...query, workingDir: workspace + '-other', conversationId: agyId }, scratch)).toBeNull();
    expect(await readSavedAgentHistory({ ...query, conversationId: '../../secrets' }, scratch)).toBeNull();
  });
});
