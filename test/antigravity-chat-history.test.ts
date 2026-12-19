import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findAntigravityTranscript, readAntigravityChatHistory } from '../src/web/antigravity-chat-history.js';
import { parseAntigravityUsageOutput } from '../src/utils/antigravity-plan-usage.js';
import { dimLines, turnWarning } from '../src/web/routes/mobile-routes.js';

const OWN = '11111111-1111-1111-1111-111111111111';
const SUB = '22222222-2222-2222-2222-222222222222';
const rows = (...entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const typed = {
  step_index: 0,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  status: 'DONE',
  created_at: '2026-01-01T10:00:00Z',
  content: '<USER_REQUEST>\nrun date\nplease\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnoise\n</ADDITIONAL_METADATA>',
};

describe('antigravity chat history', () => {
  let home: string;
  let proc: string;
  const logs = (id: string) => join(home, '.gemini/antigravity-cli/brain', id, '.system_generated/logs');

  async function transcript(id: string, text: string) {
    await mkdir(logs(id), { recursive: true });
    await writeFile(join(logs(id), 'transcript.jsonl'), text);
    return join(logs(id), 'transcript.jsonl');
  }

  /** A fake /proc entry whose process holds the given conversation locks. */
  async function process_(pid: number, children: number[], locks: string[]) {
    await mkdir(join(proc, `${pid}/task/${pid}`), { recursive: true });
    await mkdir(join(proc, `${pid}/fd`), { recursive: true });
    await writeFile(join(proc, `${pid}/task/${pid}/children`), children.join(' '));
    for (const [i, id] of locks.entries()) {
      await symlink(`${home}/.gemini/antigravity-cli/presence/${id}.lock`, join(proc, `${pid}/fd/${i}`));
    }
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agy-home-'));
    proc = await mkdtemp(join(tmpdir(), 'agy-proc-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(proc, { recursive: true, force: true });
  });

  it('finds the conversation the pane has open, past a wrapper shell and a subagent', async () => {
    const own = await transcript(OWN, rows(typed));
    await transcript(SUB, rows({ ...typed, source: 'SYSTEM' }));
    await process_(10, [11], []);
    await process_(11, [], [OWN, SUB]);
    expect(await findAntigravityTranscript(10, { home, proc })).toBe(own);
  });

  it('tells a new conversation from an agent that holds none', async () => {
    await process_(10, [], [OWN]);
    await process_(20, [], []);
    expect(await findAntigravityTranscript(10, { home, proc })).toBe('');
    expect(await findAntigravityTranscript(20, { home, proc })).toBeNull();
  });

  it('reads messages, tool calls with their results, and the context size', async () => {
    const path = await transcript(
      OWN,
      rows(
        typed,
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-01-01T10:00:01Z',
          input_tokens: 100,
          cache_read_tokens: 50,
          output_tokens: 5,
          tool_calls: [
            { name: 'run_command', args: { CommandLine: '"date"', toolSummary: '"Run date"' } },
            { name: 'read_file', args: { Path: '"/nowhere"' } },
          ],
        },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: '' },
        { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', exit_code: 0, content: 'Saturday' },
        { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'no such file' },
        { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' }
      )
    );
    const history = await readAntigravityChatHistory(path);
    expect(history.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'run date\nplease'],
      ['assistant', 'done'],
    ]);
    expect(history.tools.map((t) => [t.name, t.status, t.output])).toEqual([
      ['run_command', 'done', 'Saturday'],
      ['read_file', 'error', 'no such file'],
    ]);
    expect(history.tools[0]!.input).not.toContain('toolSummary');
    expect(history.contextReport).toEqual({ tokens: 155 });
  });

  it('parses the rows of `agy usage`, leaving out a disabled limit', () => {
    const usage = parseAntigravityUsageOutput(
      [
        'Fetching quota...',
        'Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-20T03:26:09Z',
        'Gemini Models\tFive Hour Limit Remaining\tdisabled\t',
        'Claude and GPT models\tWeekly Limit Remaining\t21%\t2026-12-25T18:29:15Z',
        'Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-12-19T22:52:49Z',
      ].join('\n')
    );
    expect(usage?.gemini?.sevenDay?.usedPercentage).toBe(100);
    expect(usage?.gemini?.fiveHour).toBeUndefined();
    expect(usage?.thirdParty?.sevenDay?.usedPercentage).toBe(79);
    expect(usage?.thirdParty?.fiveHour?.usedPercentage).toBe(0);
    expect(parseAntigravityUsageOutput('unknown command "usage"')).toBeNull();
  });
});

describe('dimmed menu descriptions', () => {
  it('names only the rows that are dim from end to end', () => {
    expect(
      dimLines(
        [
          '\x1b[94m> Upgrade\x1b[39m',
          '  \x1b[2mHigher limits\x1b[0m',
          '  Not now',
          '\x1b[1mKeys \x1b[2mesc\x1b[0m',
        ].join('\n')
      )
    ).toEqual(['Higher limits']);
  });
});

describe('agy turn warning', () => {
  it('reports the warning under the last prompt only', () => {
    expect(turnWarning('> Hi\n\n⚠ Quota limit reached.\nError ID: x\n───\n>')).toBe('⚠ Quota limit reached.');
    expect(turnWarning('> Hi\n⚠ old\n> again\n  answer')).toBe('');
  });
});
