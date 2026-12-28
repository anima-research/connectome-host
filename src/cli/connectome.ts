#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ENTRY_POINT, readCurrent } from '../update/contract.js';
import { EXACT_VERSION } from '../update/install.js';
import {
  KEEP_DATA_FLAG, goBackFromShell, goBackOffer, machineOps, readInstallRecord, type LauncherOps,
} from '../update/launcher.js';
import { serviceBun } from '../update/service-bun.js';
import {
  COMMAND_WAYS, cliWays, statusLines, type UpdateStatus,
} from '../web/update-text.js';
import { STOPPED_READING_MS } from '../client-stall.js';
import { openHost, type HostClient, type HostEvent, type NoHost } from './host-socket.js';
import { INSTALL_COMMAND, installCommandAt, shellWord } from '../update/install-command-name.js';
import { serviceCommand, serviceCommands, serviceLines, unitElsewhere } from './service.js';
import { serviceUnits } from './service-unit.js';
import { ROOT_IN_WORKDIR, SETUP_RECIPE, SETUP_SUMMARY, SETUP_USAGE, firstLine, setup, setupDirectory } from './setup.js';
import { shellCommand } from './shell.js';
import { QUARANTINE_USAGE, quarantine } from './quarantine.js';
import { backup, BACKUP_USAGE, restore, RESTORE_USAGE } from './maintenance.js';
import { STOP_IF_IDLE_USAGE, stopIfIdle } from './stop-if-idle.js';

export interface CliContext {
  root: string | null;
  argv: string[];
  out(line: string): void;
  err(line: string): void;
}

export interface CliCommand {
  name: string;
  usage: string;
  summary: string;
  words?: string[];
  run(ctx: CliContext): Promise<number>;
}

const HEALTH_WAIT_MS = 10_000;

const UPDATE_USAGE = 'connectome update [check | install | restart [wait | now | resume | <version>] | ' +
  'back [(keep | restore) [<version>]]]';

export const COMMANDS: CliCommand[] = [
  {
    name: 'setup',
    usage: SETUP_USAGE,
    summary: SETUP_SUMMARY,
    run: (ctx) => setup({ ...ctx, root: ctx.root ?? resolve(ROOT_IN_WORKDIR) }),
  },
  shellCommand,
  {
    name: 'send',
    usage: 'connectome send <text>',
    summary: 'Waits until the running agent is between turns, sends it one line, and prints what it says until ' +
      'that turn\'s work ends. If a channel message, or the end of a script or subagent the agent started, arrives ' +
      'just before the line, the agent may answer it in the same turn, and that reply prints too. A subagent or ' +
      'script the turn starts can bring a later turn: if what brings it arrives within half a second of the turn\'s ' +
      'work ending, it joins that work and its reply prints too, and this doesn\'t wait for anything later.',
    run: (ctx) => send(ctx),
  },
  {
    name: 'update',
    usage: UPDATE_USAGE,
    summary: 'Asks the running host about its updates, or to make one. Words it doesn\'t take are a usage error, which ' +
      'exits 2 before any host is looked for. It exits 1 when the host answers no, such as an install with nothing ' +
      'newer offered or one that failed, a check that couldn\'t read the registry or a back that couldn\'t read the Go ' +
      'back offer: the host\'s words on stdout say why. When no host answers a word it takes, it asks nothing and ' +
      'exits 1, saying so on stderr. The exception is back when nothing listens on the host\'s socket: then back says ' +
      'whether a Go back is offered, and back keep or back restore asks the next start to go back.',
    words: [
      'check, or no word: reads the registry, and says whether a newer release is out and what it costs.',
      'install: installs the newest final release that isn\'t deprecated beside the running one, which runs on, ' +
        'when the host\'s Bun meets that release\'s floor.',
      'restart: switches to the newest release installed: quiesces the host, gives turns in progress 2 minutes to ' +
        'end and, once they have, stops it, so that its service starts that release on trial. With <version>, only ' +
        'if that is still the release it would switch to.',
      'restart wait: when turns didn\'t end in time, waits up to 10 minutes more.',
      'restart now: when turns didn\'t end in time, stops now and cuts them off.',
      'restart resume: calls the restart off.',
      'back: says whether a Go back is offered, to which release, and what its two ways do.',
      'back keep: goes back to that release, which runs on the data as it is now.',
      'back restore: goes back to that release, and restores the copy of its data; everything since the copy was ' +
        'taken is set aside, not deleted.',
    ],
    run: update,
  },
  serviceCommand,
  {
    name: 'doctor',
    usage: 'connectome doctor',
    summary: 'Checks the service, the host, the recipe, the model calls and the Discord token, each with a next step ' +
      'for a problem. Exits 1 when a check finds a problem. The host takes one client at a time, so doctor\'s ' +
      'connection to it closes another command\'s.',
    run: async (ctx) => (await import('./doctor.js')).doctor(ctx),
  },
  {
    name: 'quarantine',
    usage: QUARANTINE_USAGE,
    summary: 'Reads, or releases one record of, the named agent\'s keyed L1 compression quarantine, through the ' +
      'running host, which asks that agent\'s own strategy. It prints the host\'s answer as JSON on stdout. Words it ' +
      'doesn\'t take are a usage error, which exits 2 before any host is looked for. It connects to the host\'s ' +
      'quarantine socket, not ipc.sock, so it closes no other client\'s connection.',
    words: [
      'inspect <agent> [<key>]: the records held, or the one with that key, with each one\'s generation, and the load ' +
        'they were read from (binding.loadId). Writes nothing. Exits 0 when the read succeeded.',
      'release <agent> <key> <generation> <load-id> --confirm "waive <key> <generation>": clears that generation of ' +
        'that record, as long as the agent\'s branch is still the load inspect named and that generation still holds ' +
        'the key; otherwise it clears nothing and says so. It starts no summary: a released span is not compressed, ' +
        'and its debt not paid. Exits 0 only when the answer is released. It never sends a release twice: when its ' +
        'answer doesn\'t come, result says whether that generation is still held. A release you send again is a new ' +
        'one, and can clear that generation if it is still held.',
      'result <agent> <key> <generation>: whether that generation still holds the key now. Exits 0 when it doesn\'t, ' +
        'which doesn\'t tell a release from anything else that clears records.',
    ],
    run: quarantine,
  },
  {
    name: 'backup',
    usage: BACKUP_USAGE,
    summary: 'Copies a stopped host into a new private generation. See docs/OFFLINE.md before use.',
    run: backup,
  },
  {
    name: 'restore',
    usage: RESTORE_USAGE,
    summary: 'Previews changes including deletions. --apply restores in place; --adopt-layout accepts identity drift. --rollback undoes pending work; --rollback --adopt-layout writes unless given --preview; --abandon clears the guard without repair. Keep stopped.',
    run: restore,
  },
  {
    name: 'stop-if-idle',
    usage: STOP_IF_IDLE_USAGE,
    summary: 'Asks the running headless host to stop if it is idle at that moment, and to keep serving otherwise. The ' +
      'host must have been started with CONNECTOME_IDLE_STOP=1. It prints one JSON result on stdout. Exits 0 once the ' +
      'host has answered closed and its process has gone, 3 when it is busy, 2 for words it doesn\'t take, before any ' +
      'host is looked for, and 1 for anything else: a refusal, a failed teardown, or an answer that didn\'t come, after ' +
      'which the host may still be stopping. It never retries or kills. It connects to the host\'s idle-stop.sock, not ' +
      'ipc.sock, so it closes no other client\'s connection.',
    words: [
      '--data-dir <absolute path>: the host\'s data directory. An install\'s own command uses the one in its record ' +
        'and refuses another; the package\'s connectome-host needs it, and never looks for an install.',
    ],
    run: (ctx) => stopIfIdle(ctx),
  },
];

const io = {
  out: (line: string) => { process.stdout.write(`${line}\n`); },
  err: (line: string) => { process.stderr.write(`${line}\n`); },
};

// Installs' own `connectome` (install-command.ts) imports this module by its path in a release and calls
// main(root, argv): keep both, since every install's command reaches every later release through them.
export async function main(root: string | null, argv: string[]): Promise<number> {
  const [word, ...rest] = argv;
  if (root === null) return fromPackage(argv);
  if (isHelp(word)) {
    usage(io.out);
    return 0;
  }
  if (word === undefined) return bare({ root, argv: rest, ...io });
  const command = COMMANDS.find((each) => each.name === word);
  if (command === undefined) {
    io.err(`connectome: there's no command ${word}.`);
    usage(io.err);
    return 2;
  }
  return command.run({ root, argv: rest, ...io });
}

function isHelp(word: string | undefined): boolean {
  return word === 'help' || word === '--help' || word === '-h';
}

function usage(print: (line: string) => void): void {
  print('connectome: an install\'s own command. Each runs the release its install runs. Its own refusals go to ' +
    'stderr, and what the host answers to update to stdout, a refusal or a failure it answers included; an error ' +
    'that stops the host\'s update command goes to stderr. send prints only what the agent says on stdout, and its ' +
    'own notes on stderr.');
  print('  connectome');
  print('      Which install this is, its release, whether its host is running, and its update state.');
  for (const command of COMMANDS) {
    print(`  ${command.usage}`);
    print(`      ${command.summary}`);
    for (const word of command.words ?? []) print(`        ${word}`);
  }
  print('  connectome help');
}

async function fromPackage(argv: string[]): Promise<number> {
  const [word] = argv;
  if (word === 'restore' && argv.includes('--data-dir')) return restore({ root: null, argv: argv.slice(1), ...io });
  if (word === 'backup' && argv.includes('--data-dir')) return backup({ root: null, argv: argv.slice(1), ...io });
  if (word === 'stop-if-idle') return stopIfIdle({ root: null, argv: argv.slice(1), ...io });
  const root = word === 'setup' ? join(setupDirectory(process.cwd(), process.env.HOME), ROOT_IN_WORKDIR)
    : resolve(ROOT_IN_WORKDIR);
  const command = join(root, INSTALL_COMMAND);
  if (existsSync(command) && (word !== 'setup' || existsSync(join(root, 'current', SETUP_RECIPE)))) {
    const ran = spawnSync(process.execPath, [command, ...argv], { stdio: 'inherit' });
    if (ran.error !== undefined) {
      io.err(`connectome: ${command} couldn't be run: ${ran.error.message}`);
      return 1;
    }
    if (ran.signal !== null) {
      io.err(`connectome: ${command} ended on ${ran.signal}, so whether what it asked of the host happened isn't ` +
        'known here. `connectome` says what runs now.');
      return 1;
    }
    return ran.status ?? 1;
  }
  if (word === 'restore') return restore({ root: null, argv: argv.slice(1), ...io });
  if (word === 'backup') return backup({ root: null, argv: argv.slice(1), ...io });
  if (word === 'setup') return setup({ root, argv: argv.slice(1), ...io });
  if (isHelp(word)) {
    usage(io.out);
    return 0;
  }
  if (word !== undefined && !COMMANDS.some((each) => each.name === word)) {
    io.err(`connectome: there's no command ${word}.`);
    usage(io.err);
    return 2;
  }
  if (existsSync(join(root, 'install.json'))) {
    io.err(`connectome: ${root} is an install without its own connectome command, which setup writes beside its ` +
      `start.js. ${setupAgain(root)}`);
    return 1;
  }
  const guide = join(import.meta.dir, '..', '..', 'docs', 'DEPLOYMENTS.md');
  io.err(`connectome: there's no connectome-host install here (${process.cwd()}). \`${firstLine()}\` sets one up: ` +
    'in this directory if it is empty or already setup\'s, and in ~/resident otherwise. A resident that runs from a ' +
    `clone moves to an install as "Moving from a clone to an install" in ${guide} says.`);
  return 1;
}

function setupAgain(root: string): string {
  const setup = `bun ${shellWord(join(import.meta.dir, '..', 'update', 'setup.ts'))}`;
  let dataDir: string;
  try {
    dataDir = readInstallRecord(root).dataDir;
  } catch {
    return `Run setup again from ${dirname(root)}, with the DATA_DIR the service gives the host: \`${setup}\`.`;
  }
  return `Run setup again from ${dirname(root)}: \`DATA_DIR=${shellWord(dataDir)} ${setup}\`.`;
}

export async function bare(ctx: CliContext, healthWaitMs = HEALTH_WAIT_MS): Promise<number> {
  const root = ctx.root!;
  ctx.out(`connectome-host install at ${root}`);
  let release: string | null;
  try {
    release = readCurrent(root);
  } catch (error) {
    ctx.err(`connectome: ${root}'s current release can't be read: ${errorText(error)}`);
    service(ctx);
    return 1;
  }
  ctx.out(`Release: ${release ?? `none is current: run setup again in ${dirname(root)}, which says how to put it right`}`);
  const status = release === null ? 1 : 0;
  const host = await reach(ctx);
  if (host === null) {
    service(ctx);
    return 1;
  }
  if ('reason' in host) {
    ctx.out(`Its host doesn't answer: ${host.reason}.`);
    if (host.down) ctx.out(startHost(root, 'ask again'));
    ctx.out('Its update state isn\'t known while no host answers.');
    service(ctx);
    return status;
  }
  ctx.out(`Its host is running: pid ${host.ready.pid}, recipe ${host.ready.recipe}.`);
  if (host.ready.turnWork === undefined) {
    ctx.out(`That host is an older release than this command, so connectome send and connectome update refuse it; ` +
      'its own /update, in the TUI or the Web UI, still works. ' +
      thisRelease(root));
  }
  host.subscribe([]);
  const health = await host.request({ type: 'panel-request', op: 'health' }, healthWaitMs);
  host.close();
  const update = health?.ok === true ? (health.data as { update?: UpdateStatus } | undefined)?.update : undefined;
  if (update === undefined) {
    ctx.out(`Its update state couldn't be read: ${health === null
      ? `no answer came within ${healthWaitMs / 1000} s, or the connection closed first`
      : String(health.error ?? 'the host gave none')}.`);
  } else {
    ctx.out(`Its update state, as the running host gives it` +
      `${update.check === null ? '' : `, from its last read of the registry at ${update.check.at}`}:`);
    const shell = host.ready.turnWork !== undefined;
    const typed = installCommandAt(root);
    const ways = shell ? cliWays(typed) : COMMAND_WAYS;
    for (const line of statusLines(update, ways)) ctx.out(`  ${line}`);
  }
  service(ctx);
  return status;
}

function service(ctx: CliContext): void {
  const lines = serviceLines(ctx.root!);
  if (lines === null) ctx.out(noService(ctx.root!));
  for (const line of lines ?? []) ctx.out(line);
}

function noService(root: string): string {
  if (serviceUnits(root, process.platform, homedir()) === null) return '`service install` hasn\'t set up a service for it here.';
  const taken = unitElsewhere(root);
  if (taken !== null) {
    return '`service install` hasn\'t set up a service for it here, and a name it would give one is taken: ' +
      `${taken.unit.file}, the file of ${taken.unit.name}, names ` +
      `${taken.runsIn === null ? 'no working directory' : `${taken.runsIn} as its working directory`}.`;
  }
  return `\`service install\` hasn't set up a service for it here: \`${shellWord(join(root, INSTALL_COMMAND))} service install <recipe>\` sets one up.`;
}

export const SEND_QUIET_LIMIT_MS = 15 * 60_000;

const SENT = 'connectome: wrote the line to the host\'s socket; what the agent says in reply prints here.';

const UNREAD = ` The host also closes it when output for it backs up and stays backed up for ${STOPPED_READING_MS / 60_000} ` +
  'minutes, as when this command is suspended.';

export async function send(ctx: CliContext, quietLimitMs = SEND_QUIET_LIMIT_MS): Promise<number> {
  const text = ctx.argv.join(' ');
  if (text.trim() === '') {
    ctx.err('connectome: usage: connectome send <text>');
    return 2;
  }
  const host = await reach(ctx);
  if (host === null) return 1;
  if ('reason' in host) {
    ctx.err(`connectome: nothing was sent: ${host.reason}.${host.down ? ` ${startHost(ctx.root!, 'send again')}` : ''}`);
    return 1;
  }
  if (host.ready.turnWork === undefined) {
    host.close();
    ctx.err('connectome: nothing was sent: the running host is an older release than this command, and it ' +
      'doesn\'t say when its agent is in a turn, so a reply here couldn\'t be told from an earlier turn\'s. ' +
      `${thisRelease(ctx.root!)} Then connectome send works.`);
    return 1;
  }
  const between = host.ready.turnWork !== true;
  const resident = host.ready.agent;
  let sent = between;
  let started = false;
  let spoke = false;
  let ended = false;
  let finished = false;
  if (!sent) ctx.err('connectome: the agent is in a turn. This waits for it to end, then sends.');
  const quiet = new Promise<'idle' | 'closed' | 'unheard'>((resolve) => {
    let limit = setTimeout(() => done('unheard'), quietLimitMs);
    const done = (how: 'idle' | 'closed' | 'unheard') => {
      finished = true;
      clearTimeout(limit);
      resolve(how);
    };
    host.onEvent((event) => {
      if (finished) return;
      clearTimeout(limit);
      limit = setTimeout(() => done('unheard'), quietLimitMs);
      const turnsDone = event.type === 'lifecycle' && (event.phase === 'turn-work-done' || event.phase === 'idle');
      if (typeof event.agentName === 'string' && event.agentName !== resident) return;
      if (!sent) {
        if (turnsDone) {
          sent = true;
          if (host.send({ type: 'text', content: text, from: 'console' })) ctx.err(SENT);
        }
        return;
      }
      const agent = String(event.agentName || 'an agent');
      if (event.type === 'inference:started') {
        started = true;
      } else if (event.type === 'inference:speech' && typeof event.content === 'string' && event.content !== '') {
        spoke = true;
        ctx.out(event.content);
      } else if (event.type === 'inference:failed' || event.type === 'inference:exhausted') {
        if (event.type === 'inference:exhausted') ended = true;
        ctx.err(`connectome: ${agent}'s inference ${event.type === 'inference:exhausted' ? 'gave up' : 'failed'}: ` +
          `${String(event.error || 'no error given')}`);
      } else if (event.type === 'inference:aborted') {
        ended = true;
        ctx.err(`connectome: ${agent}'s turn was stopped: ${String(event.reason || 'no reason given')}`);
      } else if (turnsDone && typeof event.texts === 'number' && event.texts >= 1) {
        done('idle');
      }
    });
    void host.closed.then(() => done('closed'));
  });
  if (between && host.send({ type: 'text', content: text, from: 'console' })) ctx.err(SENT);
  const how = await quiet;
  host.close();
  if (!sent) {
    ctx.err(how === 'closed'
      ? 'connectome: the connection closed before the agent\'s turn ended, so nothing was sent. The host stopping ' +
        'closes it, and so does another connectome command connecting.' + UNREAD
      : `connectome: nothing came from the host for ${quietLimitMs / 60_000} minutes while the agent was in a turn, ` +
        'so this stopped waiting, and nothing was sent.');
    return 1;
  }
  if (how === 'closed') {
    ctx.err(spoke || started
      ? `connectome: the connection closed before the agent's turn ended, so ${spoke ? 'the rest of ' : ''}its reply ` +
        'wasn\'t seen here. The host stopping closes it, and so does another connectome command connecting.' + UNREAD
      : 'connectome: the connection closed before any reply. If the host hadn\'t read the message yet, it never ' +
        'reached the agent: the host stopping closes it, and so does another connectome command connecting, and ' +
        'the host drops what it hadn\'t read.' + UNREAD);
    return 1;
  }
  if (how === 'unheard') {
    ctx.err(`connectome: nothing came from the host for ${quietLimitMs / 60_000} minutes, and it hadn't said the ` +
      'agent\'s turn ended, so this stopped waiting. The message was sent, and the agent may still be working on it.');
    return 1;
  }
  if (!started && !spoke) {
    ctx.err('connectome: the host took the message, and the agent started no turn for it before its turn work ' +
      'ended. A wake gate may have declined it, or be holding it to batch it with others. If it\'s held, the agent ' +
      'can answer it later. Sending it again won\'t undo a decline, and could deliver it twice.');
    return 1;
  }
  if (ended && !spoke) {
    ctx.err('connectome: the agent\'s turn ended without a reply.');
    return 1;
  }
  if (!spoke) {
    ctx.err('connectome: the agent\'s turn ended without saying anything here. It may have answered somewhere ' +
      'else, such as a channel, or with a tool.');
  }
  return 0;
}

export async function update(ctx: CliContext, launcher: LauncherOps = machineOps()): Promise<number> {
  const words = ctx.argv;
  if (!updateWords(words)) {
    const typed = installCommandAt(ctx.root!);
    ctx.err(`connectome: usage: ${UPDATE_USAGE.replace(/^connectome/, () => typed)}`);
    return 2;
  }
  const host = await reach(ctx);
  if (host === null) return 1;
  if ('reason' in host) return words[0] === 'back' ? backWithNoHost(ctx, words, host, launcher) : noHost(ctx, host);
  if (host.ready.turnWork === undefined) {
    host.close();
    ctx.err('connectome: nothing was asked: the running host is an older release than this command. It doesn\'t ' +
      'mark where a command\'s answer ends, so this command couldn\'t tell when to stop reading. ' +
      `${thisRelease(ctx.root!)} Then ${installCommandAt(ctx.root!)} update works.`);
    return 1;
  }
  const typed = installCommandAt(ctx.root!);
  const inShellWords = (line: string): string =>
    line.replace(/(^|[^\w/])\/update(?![\w/-])/g, (_, before: string) => `${before}${typed} update`);
  const answer = await command(host, ['/update', ...words].join(' '), (line) => ctx.out(inShellWords(line)), typed);
  host.close();
  if (answer.how === 'closed') {
    ctx.err('connectome: the host closed the connection before its answer ended, so this command can\'t tell how ' +
      'the update ended. A restart or a Go back closes it as the host stops, and so does another connectome command ' +
      `connecting. \`${typed}\` says what runs now.`);
    return 1;
  }
  if (answer.error !== undefined) {
    ctx.err(`connectome: the host's update command failed: ${inShellWords(answer.error)}`);
    return 1;
  }
  if (answer.refused) return 1;
  if (stops(words)) ctx.err(`connectome: once the host is back, \`${typed}\` says which release runs and how the switch went.`);
  return 0;
}

function stops([sub, choice]: string[]): boolean {
  return (sub === 'restart' && choice !== 'resume') || (sub === 'back' && choice !== undefined);
}

function updateWords([sub, choice, release, ...more]: string[]): boolean {
  if (more.length > 0) return false;
  const version = (word: string | undefined) => word === undefined || EXACT_VERSION.test(word);
  if (sub === undefined) return true;
  if (sub === 'check' || sub === 'install') return choice === undefined;
  if (sub === 'restart') {
    return release === undefined && (choice === undefined || ['wait', 'now', 'resume'].includes(choice) || version(choice));
  }
  if (sub === 'back') return choice === undefined ? true : (choice === 'keep' || choice === 'restore') && version(release);
  return false;
}

function backWithNoHost(ctx: CliContext, [, choice, release]: string[], host: NoHost, launcher: LauncherOps): number {
  if (!host.down) return noHost(ctx, host);
  const root = ctx.root!;
  let offer: { to: string; since: string } | null;
  try {
    const current = readCurrent(root);
    if (current === null) {
      ctx.err(`connectome: no host answers (${host.reason}), and no release is current, so there's nothing to go ` +
        `back from: run setup again in ${dirname(root)}, which says how to put it right.`);
      return 1;
    }
    offer = goBackOffer(root, current);
  } catch (error) {
    ctx.err(`connectome: no host answers (${host.reason}), and whether a Go back is offered can't be told: ` +
      `${errorText(error)}`);
    return 1;
  }
  if (offer === null) {
    ctx.err(`connectome: no host answers (${host.reason}), and no Go back is offered: the copy doesn't hold ` +
      'another installed release\'s data.');
    return 1;
  }
  if (release !== undefined && release !== offer.to) {
    ctx.err(`connectome: nothing was asked for: the Go back offered is to ${offer.to}, not ${release}.`);
    return 1;
  }
  if (choice === undefined) {
    ctx.out(`No host answers (${host.reason}). Going back to ${offer.to} is offered, with the copy of its data ` +
      `taken ${offer.since}. Either of these asks the next start to go back:`);
    const ways = cliWays(installCommandAt(root));
    ctx.out(`- ${ways.keep} ${offer.to}: ${offer.to} runs on the data as it is now.`);
    ctx.out(`- ${ways.restore} ${offer.to}: the copy is restored, and everything since ${offer.since} is set aside, not ` +
      'deleted.');
    return 0;
  }
  const typed = installCommandAt(root);
  return goBackFromShell(root, choice === 'keep' ? [KEEP_DATA_FLAG] : [],
    { ...launcher, report: (text) => ctx.err(text) }, release, cliWays(typed).back);
}

function noHost(ctx: CliContext, host: NoHost): number {
  ctx.err(`connectome: no host answers (${host.reason}).${host.down ? ` ${startHost(ctx.root!, 'ask again')}` : ''}`);
  return 1;
}

function startHost(root: string, then: string): string {
  const start = serviceCommands(root)?.start;
  return start !== undefined
    ? `If no host is running, start its service with \`${start}\`, then ${then}.`
    : `If no host is running, have its service start it with \`${startCommand(root)}\`, followed by the arguments it ` +
      `gives the host now, then ${then}.`;
}

function startCommand(root: string): string {
  return `${shellWord(serviceBun(process.execPath, process.env.PATH ?? ''))} ${shellWord(join(root, ENTRY_POINT))}`;
}

function thisRelease(root: string): string {
  return `A host started with \`${startCommand(root)}\` runs this release: have its service start ` +
    'it that way, followed by the arguments it gives the host now, and restart it.';
}

async function reach(ctx: CliContext): Promise<HostClient | NoHost | null> {
  try {
    return await openHost(ctx.root!);
  } catch (error) {
    ctx.err(`connectome: ${errorText(error)}`);
    return null;
  }
}

type Answer = { how: 'done'; error?: string; refused?: true } | { how: 'closed' };

async function command(host: HostClient, text: string, print: (line: string) => void, typed?: string): Promise<Answer> {
  host.subscribe([]);
  const corrId = `connectome-command-${process.pid}`;
  const ended = new Promise<Answer>((done) => {
    host.onEvent((event: HostEvent) => {
      if (event.corrId !== corrId) return;
      if (event.type === 'command-output') print(String(event.text ?? ''));
      else if (event.type === 'command-done') {
        done({
          how: 'done',
          ...(typeof event.error === 'string' ? { error: event.error } : {}),
          ...(event.refused === true ? { refused: true } : {}),
        });
      }
    });
    void host.closed.then(() => done({ how: 'closed' }));
  });
  host.send({ type: 'command', command: text, corrId, ...(typed === undefined ? {} : { typed }) });
  return ended;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) process.exit(await main(null, process.argv.slice(2)));
