import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session } from '../src/session.js';

const COMPOSER = ['┃', '┃  Ask anything…', '┃', '┃  Build · Model', `╹${'▀'.repeat(40)}`, 'ctrl+p commands'].join('\n');

function fake(screen: () => string, over: Record<string, unknown> = {}) {
  const self = {
    mode: 'opencode',
    _mux: { capturePaneText: screen },
    _muxSession: { muxName: 'codeman-test' },
    _cliLaunchedAt: Date.now(),
    _composerFirstSeenAt: 0,
    ...over,
  };
  return () => Session.prototype.waitForBootComposer.call(self as unknown as Session);
}

describe('Session.waitForBootComposer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds input until the composer has been up for a moment', async () => {
    let screen = '';
    const done = vi.fn();
    void fake(() => screen)().then(done);
    await vi.advanceTimersByTimeAsync(5_000);
    screen = COMPOSER;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toHaveBeenCalledWith(true);
  });

  it('refuses when the composer never appears during startup', async () => {
    const done = vi.fn();
    void fake(() => '')().then(done);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(done).toHaveBeenCalledWith(false);
  });

  it('never gates an agent that launched long ago, or another CLI', async () => {
    await expect(fake(() => '', { _cliLaunchedAt: Date.now() - 120_000 })()).resolves.toBe(true);
    await expect(fake(() => '', { mode: 'claude' })()).resolves.toBe(true);
  });
});
