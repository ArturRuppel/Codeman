/**
 * @fileoverview Tests for the OpenCode branch of GET /api/sessions/:id/last-response
 * (structured chat-history from the live pane's SQLite store).
 *
 * Uses app.inject() — no real HTTP ports needed.
 * Port: N/A (app.inject doesn't open ports)
 *
 * The route resolves the store path from `process.env.XDG_DATA_HOME` (inherited by the
 * worker), so fixture databases are written to a per-test temp XDG_DATA_HOME. A mock of
 * `node:worker_threads` runs `readSavedAgentHistory` in-process, exercising the same
 * query/normalisation code paths without spawning a real worker.
 *
 * Tests:
 *   - chat-history picks the most recently updated session in the working directory
 *   - subagent sessions (parent_id NOT NULL) are excluded
 *   - toolId details are served separately; path traversal is refused
 *   - a missing DB yields empty messages, not an error
 *   - a Docker session is gated (no structured read)
 *   - context=full keeps the pane segmenter (regression guard)
 *   - context=chat-preview is no longer served for opencode (regression guard)
 *   - response envelope carries `savedHistory: true`
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMockRouteContext, createMockSession, type MockRouteContext } from '../mocks/index.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import type { SavedAgentRequest } from '../../src/web/agent-saved-history.js';

/**
 * Mock `node:worker_threads` so the route's `getSavedAgentHistory` runs the reader
 * in-process instead of spawning a real worker (which cannot load .ts sources under vitest).
 * The mock mirrors the worker contract: on success `{ result }`, on failure `{ failed: true }`.
 */
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class FakeWorker {
      private handlers: Record<string, Array<(arg?: unknown) => void>> = {};
      constructor(_url: URL, opts: { workerData: SavedAgentRequest }) {
        queueMicrotask(async () => {
          try {
            const { readSavedAgentHistory } = await import('../../src/web/agent-saved-history.js');
            const result = await readSavedAgentHistory(opts.workerData);
            this._emit('message', { result });
          } catch (e) {
            this._emit('error', e);
          }
          this._emit('exit', 0);
        });
      }
      on(ev: string, fn: (arg?: unknown) => void) { (this.handlers[ev] ??= []).push(fn); return this; }
      once(ev: string, fn: (arg?: unknown) => void) { this.on(ev, fn); return this; }
      terminate() { return Promise.resolve(0); }
      private _emit(ev: string, arg?: unknown) { for (const fn of this.handlers[ev] ?? []) fn(arg); }
    },
  };
});

interface LocalHarness {
  app: FastifyInstance;
  ctx: MockRouteContext;
}

async function createEnvelopeHarness(
  registerFn: (app: FastifyInstance, ctx: MockRouteContext) => void
): Promise<LocalHarness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const ctx = createMockRouteContext();
  registerFn(app, ctx);

  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
    if (Buffer.isBuffer(payload) || typeof (payload as { pipe?: unknown }).pipe === 'function') {
      return done(null, payload);
    }
    const p = payload as { success?: unknown; errorCode?: unknown };
    if (p.success === false) {
      if (reply.statusCode === 200 && typeof p.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (p.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });

  installRouteErrorHandler(app);
  await app.ready();
  return { app, ctx };
}

// ── SQLite fixture helpers ──────────────────────────────────────────────────

/** Minimum OpenCode store schema the reader queries. */
const SESSION_SCHEMA = `CREATE TABLE session(id TEXT, title TEXT, directory TEXT, parent_id TEXT, time_updated TEXT)`;
const MESSAGE_SCHEMA = `CREATE TABLE message(id TEXT, session_id TEXT, data TEXT, time_created TEXT)`;
const PART_SCHEMA = `CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, data TEXT, time_created TEXT)`;

const partRow = (role: string, messageId: string, partId: string, part: object) => ({
  role,
  messageId,
  partId,
  payload: JSON.stringify(part),
});

interface InsertableSession {
  id: string;
  directory: string;
  parentId?: string | null;
  timeUpdated: string;
  title?: string;
  messages: Array<{
    id: string;
    role: string;
    parts: Array<{ id: string; data: object }>;
    timeCreated: string;
  }>;
}

function buildOpenCodeStore(xdgDataHome: string, sessions: InsertableSession[]): string {
  const dbDir = join(xdgDataHome, 'opencode');
  mkdirSync(dbDir, { recursive: true });
  const dbPath = join(dbDir, 'opencode.db');
  // Use a sync import to build the fixture before any test runs.
  // node:sqlite is available on Node 22+ (the test env).
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...args: string[]): void };
      close(): void;
    };
  };
  const db = new DatabaseSync(dbPath);
  db.exec(SESSION_SCHEMA);
  db.exec(MESSAGE_SCHEMA);
  db.exec(PART_SCHEMA);
  for (const s of sessions) {
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(
      s.id, s.title ?? '', s.directory, s.parentId ?? null, s.timeUpdated
    );
    for (const m of s.messages) {
      db.prepare('INSERT INTO message VALUES (?,?,?,?)').run(
        m.id, s.id, JSON.stringify({ role: m.role }), m.timeCreated
      );
      for (const p of m.parts) {
        db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run(
          p.id, m.id, s.id, JSON.stringify(p.data), m.timeCreated
        );
      }
    }
  }
  db.close();
  return dbPath;
}

const OC_ID_A = 'ses_fixture_aaa';
const OC_ID_B = 'ses_fixture_bbb';

describe('GET /api/sessions/:id/last-response (opencode)', () => {
  let harness: LocalHarness;
  let xdgDataHome: string;
  let prevXdgDataHome: string | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let session: any;
  let workdir: string;

  async function getLastResponse(id: string, context?: string) {
    const url = `/api/sessions/${id}/last-response${context ? `?context=${context}` : ''}`;
    const res = await harness.app.inject({ method: 'GET', url });
    return { res, body: JSON.parse(res.body) };
  }

  beforeEach(async () => {
    xdgDataHome = mkdtempSync(join(tmpdir(), 'codeman-opencode-rv-'));
    prevXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdgDataHome;

    harness = await createEnvelopeHarness(registerSessionRoutes);
    session = harness.ctx._session;
    session.mode = 'opencode';
    workdir = join(xdgDataHome, 'workdir');
    session.workingDir = workdir;
  });

  afterEach(async () => {
    if (prevXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgDataHome;
    rmSync(xdgDataHome, { recursive: true, force: true });
    await harness.app.close();
  });

  it('returns structured messages from the most recently updated session in the working directory', async () => {
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        timeUpdated: '2026-07-01T00:01:00Z',
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'say hi' } }] },
          { id: 'm2', role: 'assistant', timeCreated: '2026-07-01T00:01:00Z', parts: [{ id: 'p2', data: { type: 'text', text: 'hi there' } }] },
        ],
      },
      // An older session in the same dir — must NOT be picked.
      {
        id: OC_ID_B,
        directory: workdir,
        timeUpdated: '2026-06-30T00:00:00Z',
        messages: [
          { id: 'm3', role: 'user', timeCreated: '2026-06-30T00:00:00Z', parts: [{ id: 'p3', data: { type: 'text', text: 'old question' } }] },
        ],
      },
    ]);

    const { res, body } = await getLastResponse(session.id, 'chat-history');
    expect(res.statusCode).toBe(200);
    expect(body.data.messages.map((m: { text: string }) => m.text)).toEqual(['say hi', 'hi there']);
    expect(body.data.savedHistory).toBe(true);
  });

  it('ignores history older than a fresh pane but allows an explicit resume', async () => {
    session.createdAt = Date.parse('2026-07-02T00:00:00Z');
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        timeUpdated: String(session.createdAt - 1000),
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'old question' } }] },
        ],
      },
    ]);
    expect((await getLastResponse(session.id, 'chat-history')).body.data.messages).toEqual([]);
    session.openCodeConfig = { continueSession: OC_ID_A };
    expect((await getLastResponse(session.id, 'chat-history')).body.data.messages[0].text).toBe('old question');
  });

  it('excludes subagent sessions (parent_id NOT NULL) from live resolution', async () => {
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        parentId: OC_ID_B,
        timeUpdated: '2026-07-01T00:01:00Z',
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'subagent prompt' } }] },
        ],
      },
      {
        id: OC_ID_B,
        directory: workdir,
        timeUpdated: '2026-07-01T00:00:00Z',
        messages: [
          { id: 'm2', role: 'assistant', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p2', data: { type: 'text', text: 'main session answer' } }] },
        ],
      },
    ]);

    const { body } = await getLastResponse(session.id, 'chat-history');
    expect(body.data.messages.map((m: { text: string }) => m.text)).toEqual(['main session answer']);
  });

  it('serves tool details separately via toolId and refuses path traversal', async () => {
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        timeUpdated: '2026-07-01T00:01:00Z',
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'read notes' } }] },
          {
            id: 'm2', role: 'assistant', timeCreated: '2026-07-01T00:01:00Z',
            parts: [
              { id: 'p2', data: { type: 'text', text: 'Reading.' } },
              { id: 'p3', data: { type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'notes.md' }, output: 'Note contents here.' } } },
            ],
          },
        ],
      },
    ]);

    const url = `/api/sessions/${session.id}/last-response?context=chat-history`;
    const view = await harness.app.inject({ method: 'GET', url });
    expect(view.json().data.tools).toEqual([{ id: 'p3', name: 'read', at: 2, status: 'done' }]);
    expect(view.body).not.toContain('Note contents here.');

    const details = await harness.app.inject({ method: 'GET', url: url + '&toolId=p3' });
    expect(details.json().data.tool.output).toBe('Note contents here.');
    expect((await harness.app.inject({ method: 'GET', url: url + '&toolId=..%2Fsecret' })).statusCode).toBe(400);
  });

  it('returns empty messages (not an error) when the store file does not exist', async () => {
    const { res, body } = await getLastResponse(session.id, 'chat-history');
    expect(res.statusCode).toBe(200);
    expect(body.data).toMatchObject({ text: '', messages: [] });
    expect(body.data.savedHistory).toBe(true);
  });

  it('gates a Docker session: returns empty without reading the store', async () => {
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        timeUpdated: '2026-07-01T00:01:00Z',
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'docker question' } }] },
        ],
      },
    ]);
    session.docker = { caseName: 'box' };
    const { body } = await getLastResponse(session.id, 'chat-history');
    expect(body.data.messages).toEqual([]);
    expect(body.data.text).toBe('');
  });

  it('keeps context=full on the pane segmenter (regression guard)', async () => {
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        timeUpdated: '2026-07-01T00:01:00Z',
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'structured question' } }] },
        ],
      },
    ]);
    // terminalBuffer is empty → the pane segmenter yields no blocks.
    const { body } = await getLastResponse(session.id, 'full');
    expect(body.data.messages).toEqual([]);
    // The structured reader is NOT consulted for context=full.
    expect(body.data.text).toBe('');
  });

  it('no longer serves chat-preview for opencode (regression guard)', async () => {
    buildOpenCodeStore(xdgDataHome, [
      {
        id: OC_ID_A,
        directory: workdir,
        timeUpdated: '2026-07-01T00:01:00Z',
        messages: [
          { id: 'm1', role: 'user', timeCreated: '2026-07-01T00:00:00Z', parts: [{ id: 'p1', data: { type: 'text', text: 'structured question' } }] },
        ],
      },
    ]);
    const { res, body } = await getLastResponse(session.id, 'chat-preview');
    expect(res.statusCode).toBe(200);
    // The chat-preview route-level branch still exists but the frontend no longer requests it
    // for opencode (the server injection now excludes it from chatPreviewClis).
    expect(body.data.messages).toEqual([]);
  });
});
