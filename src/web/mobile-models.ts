/**
 * @fileoverview Model choices for the mobile client (/m/): which models each agent offers, how a
 * new session receives the pick, and how a running one switches.
 *
 * The lists come from the agents' own files, read fresh on each call (they are small):
 * - Claude: the CLI's model aliases, which always name the latest model of each family.
 * - Codex (any mode whose env sets CODEX_HOME, else ~/.codex): `models_cache.json`, the list the
 *   Codex CLI itself shows in /model, without the entries it hides; the default from config.toml.
 * - Antigravity: what `agy models` lists; the default from its settings.json.
 * - OpenCode: the providers' models in ~/.config/opencode/opencode.json, the default from `model`.
 * Other agents get no list, so the page shows no picker for them.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveAntigravityDir } from '../utils/antigravity-cli-resolver.js';
import type { CliEntry } from '../config/cli-registry/types.js';

export interface MobileModel {
  id: string;
  label: string;
}

export interface MobileModelInfo {
  /** Models to offer; empty when there is nothing to choose. */
  models: MobileModel[];
  /** What the agent uses when none is picked, for the "Default" entry; '' when unknown. */
  defaultLabel: string;
  /**
   * Where POST /api/sessions takes the pick: `{ model }` at the top level (Claude), or
   * `{ [field]: { [param]: model } }` for a CLI that takes `--model` from its own config object.
   */
  createVia: { field: string | null; param: string } | null;
  /**
   * How a running session switches: 'command' types `/model <id>`, 'picker' opens the CLI's own
   * menu (`command`, answered through the menu card), null when there is no in-session switch.
   */
  switchVia: { kind: 'command' | 'picker'; command: string } | null;
}

const CLAUDE_MODELS: MobileModel[] = [
  { id: 'fable', label: 'Fable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    return null;
  }
}

function envValue(entry: CliEntry, name: string): string | undefined {
  const exports = (entry as unknown as { env?: { exports?: Array<{ name: string; value: unknown }> } }).env?.exports;
  const hit = exports?.find((e) => e.name === name);
  return typeof hit?.value === 'string' ? hit.value : undefined;
}

async function codexModels(entry: CliEntry): Promise<{ models: MobileModel[]; defaultLabel: string }> {
  const home = envValue(entry, 'CODEX_HOME') || process.env.CODEX_HOME || join(homedir(), '.codex');
  // A second account that has not cached its list yet sees the same models as the first.
  const cache =
    (await readJson(join(home, 'models_cache.json'))) ??
    (await readJson(join(homedir(), '.codex', 'models_cache.json')));
  const raw = Array.isArray(cache) ? cache : ((cache as { models?: unknown[] } | null)?.models ?? []);
  const models: MobileModel[] = [];
  for (const m of raw as Array<{ slug?: unknown; display_name?: unknown; visibility?: unknown }>) {
    if (typeof m?.slug !== 'string' || m.visibility === 'hide') continue;
    models.push({ id: m.slug, label: typeof m.display_name === 'string' ? m.display_name : m.slug });
  }
  let defaultLabel = '';
  try {
    const toml = await readFile(join(home, 'config.toml'), 'utf-8');
    defaultLabel = /^model\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? '';
  } catch {
    /* no config: the CLI's own default */
  }
  return { models, defaultLabel };
}

async function openCodeModels(): Promise<{ models: MobileModel[]; defaultLabel: string }> {
  const cfg = (await readJson(join(homedir(), '.config', 'opencode', 'opencode.json'))) as {
    model?: unknown;
    provider?: Record<string, { name?: unknown; models?: Record<string, { name?: unknown }> }>;
  } | null;
  const models: MobileModel[] = [];
  for (const [pid, p] of Object.entries(cfg?.provider ?? {})) {
    for (const [mid, m] of Object.entries(p?.models ?? {})) {
      models.push({ id: `${pid}/${mid}`, label: typeof m?.name === 'string' ? m.name : `${pid}/${mid}` });
    }
  }
  return { models, defaultLabel: typeof cfg?.model === 'string' ? cfg.model : '' };
}

const execFileAsync = promisify(execFile);
const MODELS_TTL = 10 * 60_000;
const agyLists = new Map<string, { at: number; models: Promise<MobileModel[]> }>();

/** `agy models` prints `<id>\t<label>` rows; it asks the account, so the answer is kept a while. */
function agyModelList(binary: string): Promise<MobileModel[]> {
  const cached = agyLists.get(binary);
  if (cached && Date.now() - cached.at < MODELS_TTL) return cached.models;
  const models = execFileAsync(binary, ['models'], { timeout: 15_000 }).then(
    ({ stdout }) =>
      stdout.split('\n').flatMap((line) => {
        const [id, label] = line.trim().split('\t');
        return id && label && /^[\w.-]+$/.test(id) ? [{ id, label }] : [];
      }),
    () => {
      agyLists.delete(binary);
      return [];
    }
  );
  agyLists.set(binary, { at: Date.now(), models });
  return models;
}

async function antigravityModels(): Promise<{ models: MobileModel[]; defaultLabel: string }> {
  const dir = resolveAntigravityDir();
  const cfg = (await readJson(join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'))) as {
    model?: unknown;
  } | null;
  return {
    models: dir ? await agyModelList(join(dir, 'agy')) : [],
    defaultLabel: typeof cfg?.model === 'string' ? cfg.model : '',
  };
}

/** The model Claude Code starts with when none is given: `model` in ~/.claude/settings.json. */
async function claudeUserModel(): Promise<string> {
  const cfg = (await readJson(join(homedir(), '.claude', 'settings.json'))) as { model?: unknown } | null;
  return typeof cfg?.model === 'string' ? cfg.model : '';
}

/** Model choices for one agent; `claudeDefault` is Codeman's app-wide default for Claude, if set. */
export async function mobileModelInfo(entry: CliEntry, claudeDefault?: string): Promise<MobileModelInfo> {
  const source = entry.capabilities.model;
  const none: MobileModelInfo = { models: [], defaultLabel: '', createVia: null, switchVia: null };
  if (!source || source.source === 'none') return none;

  if (source.source === 'claude-settings-file') {
    return {
      models: CLAUDE_MODELS,
      defaultLabel: claudeDefault || (await claudeUserModel()),
      createVia: { field: null, param: 'model' },
      switchVia: { kind: 'command', command: '/model' },
    };
  }

  const createVia = { field: entry.launch.legacyConfigField ?? null, param: source.param ?? 'model' };
  const transcript = entry.capabilities.transcript;
  if (transcript === 'antigravity-jsonl') {
    return { ...(await antigravityModels()), createVia, switchVia: { kind: 'command', command: '/model' } };
  }
  if (transcript === 'codex-rollout') {
    return { ...(await codexModels(entry)), createVia, switchVia: { kind: 'picker', command: '/model' } };
  }
  if (transcript === 'opencode-sqlite') {
    return { ...(await openCodeModels()), createVia, switchVia: { kind: 'picker', command: '/models' } };
  }
  return none;
}
