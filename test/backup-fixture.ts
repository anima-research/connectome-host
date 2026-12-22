import { requestLayout } from '../src/backup/layout';
import { test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function fixtureDisk(stat = statfsSync) {
  return [tmpdir(), '/tmp', '/var/tmp'].find(dir => {
    try { return [0xef53, 0x58465342, 0x9123683e].includes(stat(dir).type >>> 0); }
    catch { return false; }
  });
}

const disk = process.platform === 'linux' ? fixtureDisk() : undefined;
const dirs: string[] = [];

export function offlineTest(name: string, run: () => void | Promise<void>, timeout: number) {
  test.skipIf(!disk)(name, async () => {
    const mask = process.umask(0o022);
    try { await run(); }
    finally {
      process.umask(mask);
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    }
  }, timeout);
}

export function fixture(workspace: unknown = { mounts: [{ name: 'work', path: '${WORK}', backend: 'direct', mode: 'read-write' }] }, optIn = true) {
  const cwd = mkdtempSync(join(disk!, 'offline-'));
  dirs.push(cwd);
  const data = join(cwd, 'data');
  const work = join(cwd, 'work');
  const vault = join(cwd, 'vault');
  const recipe = join(cwd, 'recipe.json');
  for (const dir of [data, work, vault, join(cwd, 'input'), join(cwd, 'output')]) mkdirSync(dir, { mode: 0o700 });
  const doc = JSON.parse(readFileSync('recipes/mock-test.json', 'utf8'));
  doc.modules.workspace = workspace;
  delete doc.modules.webui;
  writeFileSync(recipe, JSON.stringify(doc));
  const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, WORK: work, HOME: cwd };
  delete env.CODEX_HOME;
  const boot = (message = 'turn N', source = recipe) => {
    const result = Bun.spawnSync([process.execPath, resolve('src/index.ts'), source], {
      env, cwd, stdin: Buffer.from(message + '\n'), timeout: 15000,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  if (optIn) requestLayout(data);
  boot();
  return { cwd, data, work, vault, recipe, env, boot, destination: join(vault, 'one') };
}

export function restore(cwd: string, data: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, resolve('src/cli/connectome.ts'), 'restore', '--data-dir', data, ...args], { cwd });
  return { status: result.exitCode, stderr: result.stderr.toString(), json: JSON.parse(result.stdout.toString()) };
}
