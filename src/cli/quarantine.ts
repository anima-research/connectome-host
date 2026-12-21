/**
 * `connectome quarantine`: reads and releases keyed L1 compression-quarantine
 * records through the running host's `quarantine-request` on its quarantine
 * socket (src/quarantine-operator.ts), which asks the named agent's own
 * strategy. That socket isn't ipc.sock, so this command never takes an
 * interactive client's place. It starts no host, and never sends a release
 * twice.
 */
import type { CliContext } from './connectome.js';
import { dataDirOf, openSocket, type HostClient, type HostEvent } from './host-socket.js';
import { quarantineSocketOf } from '../quarantine-socket-path.js';
import { installCommandAt } from '../update/install-command-name.js';

export const QUARANTINE_USAGE = 'connectome quarantine (inspect <agent> [<key>] | ' +
  'release <agent> <key> <generation> <load-id> --confirm "waive <key> <generation>" | result <agent> <key> <generation>)';

const READ_WAIT_MS = 10_000;
const RELEASE_WAIT_MS = 30_000;

type Asked =
  | { verb: 'inspect'; agent: string; key?: string }
  | { verb: 'release'; agent: string; key: string; generation: string; loadId: string }
  | { verb: 'result'; agent: string; key: string; generation: string };

/** The phrase `release` takes after `--confirm`: a deliberate act, not a login. */
export function waiver(key: string, generation: string): string {
  return `waive ${key} ${generation}`;
}

/** `word` as one POSIX shell word: as it is when nothing in it is special to the shell, else single-quoted. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,.\/-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function parse(argv: string[]): Asked | string {
  const [verb, agent, key, generation, loadId, flag, phrase] = argv;
  if (agent === undefined || agent === '') return 'name the agent';
  if (verb === 'inspect' && argv.length <= 3) return { verb, agent, ...(key === undefined ? {} : { key }) };
  if (verb === 'result' && argv.length === 4) return { verb, agent, key: key!, generation: generation! };
  if (verb === 'release' && argv.length === 7 && flag === '--confirm') {
    return phrase === waiver(key!, generation!)
      ? { verb, agent, key: key!, generation: generation!, loadId: loadId! }
      : `release takes --confirm "${waiver(key!, generation!)}", word for word; nothing was asked`;
  }
  return 'those words aren\'t one of its forms';
}

export async function quarantine(ctx: CliContext): Promise<number> {
  const typed = installCommandAt(ctx.root!);
  const asked = parse(ctx.argv);
  if (typeof asked === 'string') {
    ctx.err(`connectome: ${asked}. usage: ${QUARANTINE_USAGE.replace(/^connectome/, () => typed)}`);
    return 2;
  }
  let host: Awaited<ReturnType<typeof openSocket>>;
  try {
    host = await openSocket(quarantineSocketOf(dataDirOf(ctx.root!)));
  } catch (error) {
    ctx.err(`connectome: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if ('reason' in host) {
    ctx.err(`connectome: no host answers (${host.reason}). A host older than this command opens no quarantine socket. ` +
      'Nothing was asked.');
    return 1;
  }
  try {
    return await run(ctx, host, asked, typed);
  } finally {
    host.close();
  }
}

async function run(ctx: CliContext, host: HostClient, asked: Asked, typed: string): Promise<number> {
  const ask = (request: Record<string, unknown>, waitMs: number) =>
    host.request({ type: 'quarantine-request', request }, waitMs);
  const print = (answer: Record<string, unknown>) => {
    const { type: _type, corrId: _corrId, ts: _ts, ...rest } = answer;
    ctx.out(JSON.stringify(rest, null, 2));
  };
  const read = await ask({ op: 'inspect', agent: asked.agent, ...(asked.key === undefined ? {} : { key: asked.key }) },
    READ_WAIT_MS);
  if (read === null) {
    ctx.err(`connectome: the host didn't answer within ${READ_WAIT_MS / 1000} s, or the connection closed. ` +
      'Nothing was released.');
    return 1;
  }
  if (read.status !== 'ok' || asked.verb === 'inspect') {
    print(read);
    return read.status === 'ok' ? 0 : 1;
  }
  const binding = read.binding as { namespace: string; branch: string; loadId: string };
  if (asked.verb === 'result') {
    const record = (read.records as Array<{ key: string; generation: string | null }>).find((each) => each.key === asked.key);
    const held = record !== undefined && record.generation === asked.generation;
    print({
      status: held ? 'held' : 'not-held', agent: asked.agent, key: asked.key, generation: asked.generation,
      ...(record !== undefined && !held ? { heldGeneration: record.generation } : {}), binding,
    });
    return held ? 1 : 0;
  }
  if (binding.loadId !== asked.loadId) {
    print({
      status: 'stale', binding,
      reason: `the agent's branch isn't the load ${asked.loadId} any more, so nothing was released: inspect it again`,
    });
    return 1;
  }
  const released = await ask({
    op: 'release', agent: asked.agent, key: asked.key, expectedGeneration: asked.generation, expectedBinding: binding,
  }, RELEASE_WAIT_MS);
  if (released === null) {
    ctx.err(`connectome: no answer to the release within ${RELEASE_WAIT_MS / 1000} s, or the connection closed, so ` +
      `whether it cleared that generation is unknown. Nothing was retried. \`${typed} quarantine result ` +
      `${[asked.agent, asked.key, asked.generation].map(shellWord).join(' ')}\` says whether it is still held.`);
    return 1;
  }
  print(released as HostEvent);
  return released.status === 'released' ? 0 : 1;
}
