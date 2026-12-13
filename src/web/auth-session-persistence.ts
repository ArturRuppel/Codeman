/**
 * @fileoverview Keep auth cookie sessions across server restarts (sancho fork).
 *
 * Upstream keeps cookie sessions only in memory, so every restart, update or reboot
 * signs every device out. This saves the live sessions to `~/.codeman/auth-sessions.json`
 * (mode 0600; the tokens are as sensitive as the password) every few seconds when they
 * changed, and on shutdown, and loads them back on start. Entries past their TTL are
 * dropped on load. A missing or unreadable file just means "no saved sessions".
 *
 * @module web/auth-session-persistence
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dataPath } from '../config/instance.js';
import type { StaleExpirationMap } from '../utils/index.js';
import type { AuthSessionRecord } from './ports/auth-port.js';

const FILE_NAME = 'auth-sessions.json';
const SAVE_INTERVAL_MS = 5_000;

interface SavedSession {
  token: string;
  record: AuthSessionRecord;
  savedAt: number;
}

function filePath(): string {
  return dataPath(FILE_NAME);
}

function snapshot(map: StaleExpirationMap<string, AuthSessionRecord>): SavedSession[] {
  const now = Date.now();
  const out: SavedSession[] = [];
  for (const [token, record] of map) out.push({ token, record, savedAt: now });
  return out;
}

function write(sessions: SavedSession[]): void {
  const path = filePath();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * Load saved sessions into `map`, then keep the file in step with it.
 * Returns a stop function that writes a final snapshot and clears the timer.
 */
export function persistAuthSessions(
  map: StaleExpirationMap<string, AuthSessionRecord>,
  ttlMs: number
): () => void {
  try {
    const parsed = JSON.parse(readFileSync(filePath(), 'utf-8')) as { sessions?: SavedSession[] };
    const now = Date.now();
    for (const s of parsed.sessions ?? []) {
      if (typeof s?.token !== 'string' || !s.record || typeof s.savedAt !== 'number') continue;
      if (now - s.savedAt > ttlMs) continue;
      map.set(s.token, s.record);
    }
  } catch {
    // no file yet, or unreadable: start empty
  }

  let last = '';
  let lastWrite = 0;
  const save = (force = false): void => {
    if (map.isDisposed) return;
    const sessions = snapshot(map);
    const key = sessions
      .map((s) => s.token)
      .sort()
      .join(',');
    // Re-write when the set changed, and at least once a minute so savedAt tracks use.
    if (!force && key === last && Date.now() - lastWrite < 60_000) return;
    try {
      write(sessions);
      last = key;
      lastWrite = Date.now();
    } catch (err) {
      console.warn('[auth] could not save auth sessions:', (err as Error).message);
    }
  };

  const timer = setInterval(() => save(), SAVE_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    save(true);
  };
}
