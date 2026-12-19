/** @fileoverview Routes of the phone client (/m/): ownership, restart guard, model choices. */
import { afterEach, describe, expect, it } from 'vitest';
import { createRouteTestHarness, type RouteTestHarness } from './_route-test-utils.js';
import { registerMobileRoutes } from '../../src/web/routes/mobile-routes.js';

describe('mobile routes', () => {
  let harness: RouteTestHarness;
  afterEach(async () => harness.app.close());

  async function setup(username?: string) {
    harness = await createRouteTestHarness(registerMobileRoutes, {
      sessionId: 's1',
      ...(username ? { authUser: { username, role: 'user' as const } } : {}),
    });
    const session = harness.ctx.sessions.get('s1') as unknown as Record<string, unknown> & {
      restartCli: ReturnType<typeof import('vitest').vi.fn>;
    };
    session.owner = 'alice';
    Object.defineProperty(session, 'muxName', { value: 'codeman-s1' });
    (harness.ctx.mux as unknown as Record<string, unknown>).capturePaneText = () => 'the screen';
    (harness.ctx as unknown as Record<string, unknown>).getModelConfig = async () => null;
    return session;
  }

  const screen = () => harness.app.inject({ method: 'GET', url: '/api/mobile/sessions/s1/screen' });
  const restart = () => harness.app.inject({ method: 'POST', url: '/api/mobile/sessions/s1/restart' });

  it('shows the pane to its owner', async () => {
    const session = await setup('alice');
    expect((await screen()).json().data).toEqual({ text: 'the screen', exited: false });
    session.contextReport = { tokens: 0, windowSize: 200000 };
    expect((await screen()).json().data.contextReport).toEqual({ tokens: 0, windowSize: 200000 });
  });

  it("hides another user's pane and refuses to restart it", async () => {
    process.env.CODEMAN_MULTIUSER = '1';
    try {
      const session = await setup('mallory');
      session.paneExit = { status: 0 };
      expect((await screen()).statusCode).toBe(404);
      expect((await restart()).statusCode).toBe(404);
      expect(session.restartCli).not.toHaveBeenCalled();
    } finally {
      delete process.env.CODEMAN_MULTIUSER;
    }
  });

  it('restarts only an exited agent', async () => {
    const session = await setup();
    expect((await restart()).json().success).toBe(false);
    expect(session.restartCli).not.toHaveBeenCalled();
    session.paneExit = { status: 0 };
    expect((await restart()).json().success).toBe(true);
    expect(session.restartCli).toHaveBeenCalledOnce();
  });

  it('offers Claude models as a top-level create field', async () => {
    await setup();
    const res = await harness.app.inject({ method: 'GET', url: '/api/mobile/config' });
    const claude = res.json().data.agents.find((a: { id: string }) => a.id === 'claude');
    expect(claude.createVia).toEqual({ field: null, param: 'model' });
    expect(claude.models.map((m: { id: string }) => m.id)).toContain('sonnet');
  });
});
