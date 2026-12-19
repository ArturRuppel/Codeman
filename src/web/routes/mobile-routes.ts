/**
 * @fileoverview API routes for the phone-first chat client (public/m/).
 *
 * - `GET  /api/mobile/config` — which agents have a readable chat, and each one's model choices.
 * - `GET  /api/mobile/sessions/:id/screen` — the visible pane as plain text.
 * - `POST /api/mobile/sessions/:id/restart` — relaunch an exited agent in its pane.
 *
 * - `GET  /api/mobile/sessions/:id/commands` — the user's own slash commands and skills.
 *
 * The page itself (`/m/`) is served by server.ts beside the other HTML routes.
 */

import type { FastifyInstance } from 'fastify';
import { listSlashCommands } from '../mobile-commands.js';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { enabledClis, listClis } from '../../config/cli-registry/registry.js';
import { mobileModelInfo } from '../mobile-models.js';
import { findSessionOrFail, persistAndBroadcastSession } from '../route-helpers.js';
import type { ConfigPort, EventPort, InfraPort, SessionPort } from '../ports/index.js';

const CHAT_TRANSCRIPTS = ['claude-jsonl', 'codex-rollout', 'opencode-sqlite'];

export function registerMobileRoutes(
  app: FastifyInstance,
  ctx: SessionPort & EventPort & ConfigPort & InfraPort
): void {
  app.get('/api/mobile/config', async () => {
    const clis = listClis();
    const claudeDefault = (await ctx.getModelConfig())?.defaultModel;
    return {
      success: true,
      data: {
        chatModes: clis.filter((e) => CHAT_TRANSCRIPTS.includes(e.capabilities.transcript)).map((e) => e.id),
        // Modes that mirror the pane behind a guarded composer.
        previewModes: clis.filter((e) => e.capabilities.chatPreview === true).map((e) => e.id),
        agents: await Promise.all(
          enabledClis().map(async (e) => ({
            id: e.id,
            label: e.label,
            // Keys in the existing admin-only SSE plan snapshot. Never infer a provider from a name.
            planSource: e.capabilities.statusLineTelemetry
              ? 'statusline'
              : e.capabilities.transcript === 'codex-rollout'
                ? 'codex'
                : undefined,
            ...(await mobileModelInfo(e, claudeDefault)),
          }))
        ),
      },
    };
  });

  // Lets the client show a menu the agent drew (folder trust, login, a Codex approval) and
  // whether the agent has exited.
  app.get('/api/mobile/sessions/:id/screen', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const muxName = !session.isAdopted && !session.remote ? session.muxName : undefined;
    const text = muxName ? (ctx.mux.capturePaneText?.(muxName) ?? null) : null;
    return {
      success: true,
      data: { text: text ?? '', exited: !!session.paneExit, contextReport: session.contextReport },
    };
  });

  app.get('/api/mobile/sessions/:id/commands', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const local = !session.remote && !session.isAdopted;
    return {
      success: true,
      data: { commands: local ? await listSlashCommands(session.mode, session.workingDir) : [] },
    };
  });

  // The agent in the pane exited (remain-on-exit keeps the pane, and Codeman's attach client
  // with it, so `/interactive` refuses): relaunch it in the same pane. Only for an exited
  // agent, so it can never kill one that runs.
  app.post('/api/mobile/sessions/:id/restart', async (req) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    if (session.isAdopted || session.remote) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Only local Codeman sessions can be restarted here');
    }
    if (!session.paneExit) {
      return createErrorResponse(ApiErrorCode.CONFLICT, 'The agent is still running');
    }
    const restarted = await session.restartCli();
    persistAndBroadcastSession(ctx, session);
    return restarted
      ? { success: true }
      : createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'The pane could not be restarted');
  });
}
