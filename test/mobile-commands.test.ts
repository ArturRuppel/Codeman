import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listSlashCommands } from '../src/web/mobile-commands.js';

let root: string;
const file = async (path: string) => {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), 'x');
};
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cmds-'));
  await file('work/.claude/commands/ship.md');
  await file('work/.claude/commands/git/tidy.md');
  await file('work/.claude/commands/bad name.md');
  await file('home/.claude/skills/synced/id/pdf/SKILL.md');
  await file('home/.claude/skills/.trash/old/SKILL.md');
  await file('store/linked/SKILL.md');
  await symlink(join(root, 'store/linked'), join(root, 'home/.claude/skills/linked'));
  await file('home/.config/opencode/command/review.md');
});
afterAll(() => rm(root, { recursive: true, force: true }));

it('lists Claude commands and skills, and OpenCode commands', async () => {
  const list = async (mode: string) =>
    (await listSlashCommands(mode, join(root, 'work'), join(root, 'home'))).map((c) => c.name);
  expect(await list('claude')).toEqual(['git:tidy', 'linked', 'pdf', 'ship']);
  expect(await list('opencode')).toEqual(['review']);
  expect(await list('shell')).toEqual([]);
});
