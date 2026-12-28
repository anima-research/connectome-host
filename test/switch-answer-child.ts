import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectWhenAccepting } from './ipc-connect.js';

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(10);
  }
}

export interface AskedChild {
  ask(request: Record<string, unknown>): Promise<Record<string, unknown>>;
  send(message: Record<string, unknown>): void;
  log(): string;
  extensionIdle(idle: boolean): void;
  end(): void;
}

export async function askedChild(mode: string, env: Record<string, string> = {}): Promise<AskedChild> {
  const dir = mkdtempSync(join(tmpdir(), 'headless-switch-answer-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./mock-headless-switch-answer-child.ts', import.meta.url))], {
    env: { ...process.env, ...env, DATA_DIR: dir, ANSWER_MODE: mode }, stdio: 'ignore',
  });
  const end = (): void => {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    await until(() => existsSync(join(dir, 'ipc.sock')), 'socket');
    const socket = await connectWhenAccepting(join(dir, 'ipc.sock'));
    const events: Array<Record<string, unknown>> = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) events.push(JSON.parse(line));
      }
    });
    await until(() => events.some((event) => event.type === 'lifecycle' && event.phase === 'ready'), 'ready');
    const send = (message: Record<string, unknown>): void => { socket.write(JSON.stringify(message) + '\n'); };
    send({ type: 'subscribe', events: [] });
    let asks = 0;
    return {
      send,
      ask: async (request) => {
        const corrId = `look-${++asks}`;
        send({ type: 'update-request', corrId, request });
        await until(() => events.some((event) => event.corrId === corrId), 'the answer');
        return events.find((event) => event.corrId === corrId)!;
      },
      log: () => readFileSync(join(dir, 'headless.log'), 'utf8'),
      extensionIdle: (idle) => {
        if (idle) writeFileSync(join(dir, 'extension-idle'), '');
        else rmSync(join(dir, 'extension-idle'));
      },
      end: () => { socket.destroy(); end(); },
    };
  } catch (error) {
    end();
    throw error;
  }
}

export async function answerToQuiesce(mode: string, before: Array<Record<string, unknown>> = []): Promise<Record<string, unknown>> {
  const child = await askedChild(mode);
  try {
    for (const message of before) child.send(message);
    return await child.ask({ op: 'quiesce', to: '9.9.9', waitMs: 0 });
  } finally {
    child.end();
  }
}
