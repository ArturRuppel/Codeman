/**
 * @fileoverview The user's own slash commands and skills, for the phone page's command sheet.
 *
 * Read from the folders each CLI documents: Claude's `.claude/commands` and `.claude/skills`
 * (project and home), Antigravity's skills folders, OpenCode's `command(s)` folders. Names only; no file content is served.
 *
 * @see web/routes/mobile-routes.ts
 */

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { getCli } from '../config/cli-registry/registry.js';

export interface SlashCommand {
  name: string;
  kind: 'command' | 'skill';
}

const MAX_COMMANDS = 60;
// Plain names only: what is listed gets typed into the agent's prompt.
const SAFE_NAME = /^[\w-]+(?::[\w-]+)*$/;

async function walk(dir: string, depth: number): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(
    entries
      // `.trash` and other hidden folders hold nothing the CLI offers.
      .filter((e) => !e.name.startsWith('.'))
      .map(async (e) => {
        const path = join(dir, e.name);
        // Symlinked skill folders are common; the depth limit bounds any loop.
        if (e.isDirectory() || (e.isSymbolicLink() && !e.name.endsWith('.md'))) {
          if (depth > 0) return walk(path, depth - 1);
          return [];
        }
        return [path];
      })
  );
  return found.flat();
}

async function commandsIn(dir: string): Promise<SlashCommand[]> {
  return (await walk(dir, 2))
    .filter((p) => p.endsWith('.md'))
    .map((p) => ({ name: relative(dir, p).slice(0, -3).split(sep).join(':'), kind: 'command' as const }));
}

async function skillsIn(dir: string): Promise<SlashCommand[]> {
  return (await walk(dir, 3))
    .filter((p) => p.endsWith(`${sep}SKILL.md`))
    .map((p) => ({ name: p.split(sep).at(-2) ?? '', kind: 'skill' as const }));
}

export async function listSlashCommands(mode: string, workingDir: string, home = homedir()): Promise<SlashCommand[]> {
  // The transcript format names the CLI family, so a custom entry built on one is covered too.
  const family = getCli(mode)?.capabilities.transcript;
  const lists =
    family === 'claude-jsonl'
      ? [workingDir, home].flatMap((root) => [
          commandsIn(join(root, '.claude', 'commands')),
          skillsIn(join(root, '.claude', 'skills')),
        ])
      : family === 'antigravity-jsonl'
        ? [skillsIn(join(workingDir, '.agents', 'skills')), skillsIn(join(home, '.gemini', 'config', 'skills'))]
        : family === 'opencode-sqlite'
          ? [join(workingDir, '.opencode'), join(home, '.config', 'opencode')].flatMap((root) => [
              commandsIn(join(root, 'command')),
              commandsIn(join(root, 'commands')),
            ])
          : [];
  const byName = new Map<string, SlashCommand>();
  // The project's entry comes first and wins over the home one.
  for (const c of (await Promise.all(lists)).flat()) {
    if (SAFE_NAME.test(c.name) && !byName.has(c.name)) byName.set(c.name, c);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_COMMANDS);
}
