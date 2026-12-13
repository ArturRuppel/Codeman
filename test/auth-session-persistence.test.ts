import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StaleExpirationMap } from '../src/utils/index.js';
import { persistAuthSessions } from '../src/web/auth-session-persistence.js';
import type { AuthSessionRecord } from '../src/web/ports/auth-port.js';

const TTL = 60 * 60 * 1000;
const rec = (ip: string): AuthSessionRecord => ({ ip, ua: 'test', createdAt: 1, method: 'basic' });
const newMap = () => new StaleExpirationMap<string, AuthSessionRecord>({ ttlMs: TTL, refreshOnGet: true });

describe('auth session persistence', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cm-auth-'));
    process.env.CODEMAN_DATA_DIR = dir;
  });
  afterEach(() => {
    delete process.env.CODEMAN_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps sessions across a restart, in a 0600 file', () => {
    const a = newMap();
    const stopA = persistAuthSessions(a, TTL);
    a.set('tok-1', rec('1.1.1.1'));
    stopA();
    a.dispose();
    expect(statSync(join(dir, 'auth-sessions.json')).mode & 0o777).toBe(0o600);

    const b = newMap();
    const stopB = persistAuthSessions(b, TTL);
    expect(b.get('tok-1')?.ip).toBe('1.1.1.1');
    stopB();
    b.dispose();
  });

  it('drops saved sessions older than the TTL and survives a bad file', () => {
    const path = join(dir, 'auth-sessions.json');
    writeFileSync(path, JSON.stringify({ version: 1, sessions: [{ token: 'old', record: rec('x'), savedAt: Date.now() - 2 * TTL }] }));
    const m = newMap();
    const stop = persistAuthSessions(m, TTL);
    expect(m.get('old')).toBeUndefined();
    stop();
    writeFileSync(path, '{not json');
    const n = newMap();
    expect(() => persistAuthSessions(n, TTL)()).not.toThrow();
    expect(JSON.parse(readFileSync(path, 'utf-8')).sessions).toEqual([]);
    m.dispose();
    n.dispose();
  });
});
