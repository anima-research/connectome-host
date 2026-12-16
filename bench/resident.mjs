// What a long-lived resident costs: memory, disk writes, CPU and start time of a
// real host on a synthetic store, with a fake model answering over HTTP from this
// process, so none of its work is counted. Linux only: it reads /proc.
//
//   bun bench/resident.mjs                      # make a store, then measure
//   bun bench/resident.mjs --make /tmp/store    # only make one
//   bun bench/resident.mjs --store /tmp/store   # measure a copy of that one
//
// Compare builds on ONE store: a change can alter how a store is written too.
// bench/use.sh puts another build of a package in node_modules. The --paced turns
// come first, one every 1.5 s: the store syncs on a 1 s timer, so back-to-back
// turns (--turns) share a sync that a resident's turns each pay for. `written` is
// what the host passed to write calls, `to disk` what reached the device.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ContextManager } from '@animalabs/context-manager';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { buildFrameworkStrategy } from '../src/framework-strategy.ts';

const root = resolve(import.meta.dir, '..');
const { values: opt } = parseArgs({
  options: {
    make: { type: 'string' }, store: { type: 'string' }, json: { type: 'boolean' },
    messages: { type: 'string', default: '5000' }, branches: { type: 'string', default: '8' },
    turns: { type: 'string', default: '1000' }, paced: { type: 'string', default: '40' }, idle: { type: 'string', default: '60' },
    pauses: { type: 'string', default: '200' }, probe: { type: 'string' },
  },
});
const n = (key) => Number(opt[key]);
const MODEL = 'claude-opus-4-6';
const recipe = {
  name: 'Resident benchmark',
  agent: { name: 'agent', provider: 'anthropic', model: MODEL, systemPrompt: 'You are a synthetic resident.', timezone: 'UTC' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: { host: '127.0.0.1' } },
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const mb = (bytes) => bytes / 1048576;
const say = (line) => process.stderr.write(`${line}\n`);

// The pause meter: asks the host's /healthz every 10 ms until stdin closes. It runs as
// a process of its own, so that a wait is the host's and not this benchmark's.
if (opt.probe) {
  const waits = [];
  let asking = true;
  process.stdin.on('end', () => { asking = false; }).resume();
  while (asking) {
    const asked = performance.now();
    const answer = await fetch(opt.probe);
    await answer.arrayBuffer();
    if (!answer.ok) throw new Error(`${opt.probe} answered ${answer.status}`);
    waits.push(performance.now() - asked);
    if (waits.length === 1) console.log('asking');
    await sleep(10);
  }
  waits.sort((a, b) => a - b);
  console.log(JSON.stringify({ answers: waits.length, middleMs: waits[waits.length >> 1], longestMs: waits.at(-1), over100ms: waits.filter((w) => w > 100).length }));
  process.exit(0);
}

// The same store for the same options: a seeded generator (mulberry32).
let seed = 1;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS = 'the store keeps a record of every turn and reads it back when the agent opens its past again after a restart'.split(' ');
const prose = (chars) => {
  let text = '';
  while (text.length < chars) text += `${WORDS[Math.floor(random() * WORDS.length)]} `;
  return text.slice(0, chars);
};
const image = (bytes) => {
  const data = Buffer.alloc(bytes);
  for (let i = 0; i + 4 <= bytes; i += 4) data.writeUInt32LE(random() * 4294967296, i);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(data);
  return { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: data.toString('base64') } };
};

async function makeStore(path) {
  const started = Date.now();
  // The memory strategy reports each fold; a store takes thousands.
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  const adapter = new MockAdapter({ defaultResponse: prose(1200), completeDelayMs: 0, streamChunkDelayMs: 0, streamChunkSize: 1200 });
  const strategy = () => buildFrameworkStrategy(recipe, MODEL, 'UTC', undefined, 'agent');
  const cm = await ContextManager.open({ path, namespace: 'agents/agent', strategy: strategy(), membrane: new Membrane(adapter) });
  // Without tool definitions a history with tool calls is not folded.
  cm.setToolDefinitions([{ name: 'read', description: 'Read a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }]);
  const store = cm.getStore();
  store.registerState({ id: 'framework/inference-log', strategy: 'append_log', deltaSnapshotEvery: 100, fullSnapshotEvery: 20 });
  const at = (i) => ({ external: { channelId: `channel-${i % 12}`, messageId: `m${i}` } });
  let folds = 0;
  const fold = async (most) => { for (let k = 0; k < most && !cm.isReady(); k++, folds++) await cm.tick(); };
  const every = Math.ceil(n('messages') / (n('branches') + 1));
  for (let i = 0; i < n('messages'); i++) {
    if (i % 100 === 50) {
      cm.addMessage('user', [{ type: 'text', text: prose(80) }, image(150_000)], at(i));
    } else if (i % 20 === 1) {
      cm.addMessage('agent', [{ type: 'tool_use', id: `call-${i}`, name: 'read', input: { path: `notes/${i}.md` } }]);
      cm.addMessage('user', [{ type: 'tool_result', toolUseId: `call-${i}`, content: prose(2_000 + 58_000 * random() ** 3) }]);
      i++;
    } else {
      cm.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: prose(100 + 700 * random()) }], at(i));
    }
    if (i % 4 === 0) store.appendToStateJson('framework/inference-log', { timestamp: i, agentName: 'agent', success: true, durationMs: 900, usage: { input: 1000, output: 100 }, note: prose(300) });
    for (let k = 0; k < 3; k++) store.appendJson('bench/event', { kind: 'trace', at: i, note: prose(60) });
    if (i % every === every - 1) {
      const child = await cm.derive({ branch: `side-${i}`, strategy: strategy() });
      for (let k = 0; k < 20; k++) child.addMessage(k % 2 ? 'agent' : 'user', [{ type: 'text', text: prose(300) }], at(k));
      child.close();
      // Opened once more, as after a restart: only an opened branch gets field
      // indexes of its own, which are most of an old store's state-indexes.bin.
      (await ContextManager.open({ store: store.view(`side-${i}`), namespace: 'agents/agent', strategy: strategy() })).close();
    }
    // Fold as a resident would have, so opening the store has no backlog.
    if (i % 50 === 0) await fold(64);
    if (i % 200 === 0) adapter.clearRequestLog(); // it keeps every request
    if (i % 2000 === 0) say(`  ${i} messages, ${((Date.now() - started) / 1000).toFixed(0)} s`);
  }
  await fold(5000);
  if (!cm.isReady()) throw new Error('the store still has memories to write after 5,000 more');
  store.sync();
  cm.close();
  Object.assign(console, { log, warn, error });
  say(`  store made in ${((Date.now() - started) / 1000).toFixed(0)} s, ${folds} memories written`);
}

/** A model that answers at once, and calls a tool on every fifth agent turn. */
function fakeModel() {
  let calls = 0;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    if (!req.url.startsWith('/v1/messages') || req.method !== 'POST') return res.writeHead(404).end('{}');
    const { stream, messages, tools } = JSON.parse(body.toString());
    const input = Math.ceil(body.length / 4);
    if (req.url.includes('count_tokens')) return res.end(JSON.stringify({ input_tokens: input }));
    calls++;
    const afterTool = JSON.stringify(messages.at(-1)).includes('tool_result');
    const now = tools?.find((tool) => /time.*now/.test(tool.name))?.name;
    const block = calls % 5 === 0 && now && !afterTool
      ? { type: 'tool_use', id: `toolu_bench${calls}`, name: now, input: {} }
      : { type: 'text', text: prose(600) };
    const usage = { input_tokens: 100, cache_read_input_tokens: input, cache_creation_input_tokens: 500, output_tokens: 150 };
    const message = { id: `msg_bench${calls}`, type: 'message', role: 'assistant', model: MODEL, stop_sequence: null, usage };
    const stop_reason = block.type === 'text' ? 'end_turn' : 'tool_use';
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...message, content: [block], stop_reason }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { ...message, content: [], stop_reason: null } });
    send('content_block_start', { index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : block });
    if (block.type === 'text') for (let i = 0; i < block.text.length; i += 60) send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text.slice(i, i + 60) } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 150 } });
    send('message_stop', {});
    res.end();
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}`, calls: () => calls })));
}

const fields = (path) => Object.fromEntries([...readFileSync(path, 'utf8').matchAll(/^(\w+):\s+(\d+)/gm)].map((m) => [m[1], Number(m[2])]));
function reading(pid) {
  const io = fields(`/proc/${pid}/io`);
  const memory = fields(`/proc/${pid}/status`);
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return {
    at: Date.now(), cpuMs: (Number(stat[11]) + Number(stat[12])) * 10, written: io.wchar, disk: io.write_bytes, read: io.rchar,
    rss: memory.VmRSS * 1024, peak: memory.VmHWM * 1024,
  };
}

/** Bytes written per file: a replaced file (new inode) counts whole, a grown one by its growth. */
function watchFiles(dir) {
  const seen = new Map(), written = new Map();
  const look = () => {
    for (const name of readdirSync(dir, { recursive: true })) {
      let now;
      try { now = statSync(join(dir, name)); } catch { continue; }
      if (!now.isFile()) continue;
      const before = seen.get(name);
      seen.set(name, now);
      const bytes = before?.ino === now.ino ? Math.max(0, now.size - before.size) : now.size;
      const key = name.replace(/^sessions\/[^/]+\//, '').replace(/^blobs\/.*/, 'blobs/').replace(/\.\d{4}-.*\.jsonl/, '.jsonl').replace(/\.tmp.*/, '.tmp');
      if (bytes > 0) written.set(key, (written.get(key) ?? 0) + bytes);
    }
  };
  look();
  written.clear();
  const timer = setInterval(look, 100);
  return { take: () => { look(); const taken = new Map(written); written.clear(); return taken; }, stop: () => clearInterval(timer) };
}

function builds() {
  return ['chronicle', 'context-manager', 'agent-framework', 'membrane'].map((name) => {
    const dir = join(root, 'node_modules/@animalabs', name);
    const hash = createHash('sha256');
    for (const file of readdirSync(dir, { recursive: true }).filter((f) => /^(src\/.*\.ts|[^/]*\.node|index\.js)$/.test(f)).sort()) hash.update(file).update(readFileSync(join(dir, file)));
    return `${name} ${JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version} (${hash.digest('hex').slice(0, 8)})`;
  }).join(', ');
}

async function startHost(work, model) {
  const data = join(work, 'data');
  const spawned = Date.now();
  const host = spawn('bun', [join(root, 'src/index.ts'), join(work, 'recipe.json'), '--headless'], {
    cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: work, TMPDIR: tmpdir(), DATA_DIR: data, ANTHROPIC_API_KEY: 'bench', ANTHROPIC_BASE_URL: model.url },
  });
  let said = '';
  for (const stream of [host.stdout, host.stderr]) stream.on('data', (text) => { said = (said + text).slice(-4000); });
  let ended = false, stopping = false;
  host.on('exit', (code, signal) => { ended = true; if (!stopping) { say(said); say(`the host exited early: ${code ?? signal}`); process.exit(1); } });

  const waiting = [];
  let socket;
  while (!socket) {
    socket = await new Promise((done) => {
      const s = connect(join(data, 'ipc.sock'), () => done(s));
      s.on('error', () => done(null));
    });
    if (!socket) await sleep(50);
  }
  let buffered = '';
  socket.on('data', (text) => {
    buffered += text;
    const lines = buffered.split('\n');
    buffered = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === 'inference:exhausted' || event.type === 'inference:aborted') { say(line.slice(0, 2000)); process.exit(1); }
      const i = waiting.findIndex((w) => w.wants(event));
      if (i >= 0) waiting.splice(i, 1)[0].done(event);
    }
  });
  const next = (what, wants) => new Promise((done, fail) => {
    const limit = setTimeout(() => fail(new Error(`no ${what} within 10 minutes`)), 600_000);
    waiting.push({ wants, done: (event) => { clearTimeout(limit); done(event); } });
  });
  const send = (command) => socket.write(`${JSON.stringify(command)}\n`);
  await next('ready event', (e) => e.type === 'lifecycle' && e.phase === 'ready');
  const startMs = Date.now() - spawned;
  send({ type: 'subscribe', events: ['lifecycle', 'inference:completed', 'inference:exhausted', 'inference:aborted'] });
  const stop = async () => {
    stopping = true;
    const stopAt = Date.now();
    send({ type: 'shutdown' });
    while (!ended && Date.now() - stopAt < 60_000) await sleep(20);
    if (!ended) host.kill('SIGKILL');
    return Date.now() - stopAt;
  };
  return { pid: host.pid, spawned, startMs, send, next, stop };
}

async function measure(work) {
  const model = await fakeModel();
  const free = createServer().listen(0, '127.0.0.1');
  await new Promise((done) => free.once('listening', done));
  recipe.modules.webui.port = free.address().port;
  await new Promise((done) => free.close(done));
  writeFileSync(join(work, 'recipe.json'), JSON.stringify(recipe));
  // The first start pays once for what a resident's restarts don't: bun's
  // transpiler cache and whatever this build adds to a store it hasn't opened.
  const first = await startHost(work, model);
  await sleep(5000);
  await first.stop();
  say(`  first start: ${(first.startMs / 1000).toFixed(1)} s`);
  const files = watchFiles(join(work, 'data'));
  const { pid, spawned, startMs, send, next, stop } = await startHost(work, model);
  const legs = [];
  let last = { at: spawned, cpuMs: 0, written: 0, disk: 0, read: 0 }, lastCalls = model.calls();
  const leg = (name, turns = 0) => {
    const now = reading(pid);
    const seconds = (now.at - last.at) / 1000;
    legs.push({
      name, turns, seconds, rssMb: mb(now.rss), peakMb: mb(now.peak), cpuPercent: (now.cpuMs - last.cpuMs) / seconds / 10, cpuMs: now.cpuMs - last.cpuMs,
      writtenMb: mb(now.written - last.written), diskMb: mb(now.disk - last.disk), readMb: mb(now.read - last.read), modelCalls: model.calls() - lastCalls,
      files: Object.fromEntries([...files.take()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([file, bytes]) => [file, mb(bytes)])),
    });
    last = now;
    lastCalls = model.calls();
    say(`  ${name}: ${seconds.toFixed(0)} s`);
  };
  const turn = async (i) => {
    const done = next(`end of turn ${i}`, (e) => e.type === 'inference:completed');
    send({ type: 'text', content: prose(i % 20 === 0 ? 20_000 : 400) });
    await done;
  };
  await sleep(10_000);
  leg('open');
  for (let i = 0; i < n('paced'); i++) await Promise.all([turn(i), sleep(1500)]);
  leg('paced turns', n('paced'));
  for (let i = 0; i < n('turns'); i++) await turn(i);
  leg('fast turns', n('turns'));
  await sleep(10_000);
  leg('settle');
  await sleep(n('idle') * 1000);
  leg('idle');
  for (const end = Date.now() + n('idle') * 1000; Date.now() < end;) {
    const [answer] = await Promise.all([fetch(`http://127.0.0.1:${recipe.modules.webui.port}/healthz`), sleep(1200)]);
    if (!answer.ok) throw new Error(`/healthz answered ${answer.status}`);
    await answer.arrayBuffer();
  }
  leg('health');
  const probe = spawn('bun', [import.meta.path, '--probe', `http://127.0.0.1:${recipe.modules.webui.port}/healthz`], { stdio: ['pipe', 'pipe', 'inherit'] });
  let heard = '', probing = true;
  probe.stdout.on('data', (text) => { heard += text; });
  const probed = new Promise((done) => probe.on('close', () => { probing = false; done(); }));
  while (probing && !heard.includes('\n')) await sleep(20);
  for (let i = 0; i < n('pauses'); i++) await turn(i);
  probe.stdin.end();
  await probed;
  const pauses = JSON.parse(heard.split('\n')[1]);
  leg('pauses', n('pauses'));
  const stopMs = await stop();
  files.stop();
  model.server.close();
  return { firstStartMs: first.startMs, startMs, stopMs, pauses, legs };
}

function report({ firstStartMs, startMs, stopMs, pauses, legs }) {
  const by = Object.fromEntries(legs.map((l) => [l.name, l]));
  const { open, idle, health } = by, paced = by['paced turns'], fast = by['fast turns'];
  const per = (total, count) => (count ? total / count : 0);
  console.log(`first start ${(firstStartMs / 1000).toFixed(1)} s, start ${(startMs / 1000).toFixed(1)} s, stop ${(stopMs / 1000).toFixed(1)} s`);
  console.log('leg          seconds   RSS MB  peak MB    CPU %  written MB  to disk MB  model calls');
  for (const l of legs) console.log([l.name.padEnd(11), ...[l.seconds, l.rssMb, l.peakMb, l.cpuPercent, l.writtenMb, l.diskMb].map((v, i) => v.toFixed(1).padStart([8, 8, 8, 8, 11, 11][i])), String(l.modelCalls).padStart(12)].join(' '));
  for (const l of legs) console.log(`  ${l.name} wrote (MB): ${Object.entries(l.files).map(([file, size]) => `${file} ${size.toFixed(1)}`).join(', ') || 'nothing'}`);
  console.log([
    '', `memory after opening      ${open.rssMb.toFixed(0)} MB (peak ${open.peakMb.toFixed(0)})`,
    `memory after ${n('turns')} turns   ${idle.rssMb.toFixed(0)} MB (peak ${idle.peakMb.toFixed(0)})`,
    `written per turn          ${per(paced.writtenMb, paced.turns).toFixed(2)} MB (paced), ${per(fast.writtenMb, fast.turns).toFixed(2)} MB (back to back)`,
    `CPU per turn              ${per(fast.cpuMs, fast.turns).toFixed(0)} ms`,
    `written per idle minute   ${(idle.writtenMb / idle.seconds * 60).toFixed(2)} MB`,
    `idle CPU                  ${idle.cpuPercent.toFixed(2)} % (${health.cpuPercent.toFixed(2)} % with 50 health checks a minute)`, `start time                ${(startMs / 1000).toFixed(1)} s`,
    `longest pause             ${pauses.longestMs.toFixed(0)} ms in ${n('pauses')} turns (${pauses.over100ms} of ${pauses.answers} answers took over 100 ms, the middle one ${pauses.middleMs.toFixed(1)} ms)`,
  ].join('\n'));
}

const SESSION = 'bench0001';
if (opt.make) {
  if (existsSync(opt.make)) throw new Error(`${opt.make} is there already`);
  await makeStore(opt.make);
} else {
  if (process.platform !== 'linux') throw new Error('this benchmark reads /proc, so it measures on Linux only');
  const work = mkdtempSync(join(tmpdir(), 'resident-bench-'));
  process.on('exit', () => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, 'data/sessions'), { recursive: true });
  const store = join(work, 'data/sessions', SESSION);
  if (opt.store) cpSync(opt.store, store, { recursive: true });
  else await makeStore(store);
  const now = new Date().toISOString();
  writeFileSync(join(work, 'data/sessions.json'), JSON.stringify({ version: 1, activeSessionId: SESSION, sessions: { [SESSION]: { id: SESSION, name: 'bench', manuallyNamed: true, createdAt: now, lastAccessedAt: now } } }));
  const size = (dir) => readdirSync(dir, { recursive: true }).reduce((sum, f) => sum + (statSync(join(dir, f)).isFile() ? statSync(join(dir, f)).size : 0), 0);
  console.log(`bun ${Bun.version}; ${builds()}`);
  console.log(`store: ${opt.store ?? `${n('messages')} messages, ${n('branches')} branches`}, ${mb(size(store)).toFixed(0)} MB, state-indexes.bin ${mb(statSync(join(store, 'state-indexes.bin')).size).toFixed(1)} MB; disk: ${work}`);
  const result = await measure(work);
  report(result);
  if (opt.json) console.log(JSON.stringify(result));
  process.exit(0);
}
