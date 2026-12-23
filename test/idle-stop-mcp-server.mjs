import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const marks = process.env.FIXTURE_MARKS ?? process.cwd();
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const inputSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['stream', 'private'] },
    to: { type: 'string' },
    topic: { type: 'string' },
    content: { type: 'string' },
    attachments: {
      type: 'array',
      items: { type: 'object', properties: { name: { type: 'string' }, data: { type: 'string' }, mime_type: { type: 'string' } } },
    },
  },
};
let calls = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0.0.0' } } });
  } else if (method === 'tools/list') {
    send({ id, result: { tools: [{ name: 'send_message', description: 'fixture', inputSchema }] } });
  } else if (method === 'tools/call') {
    const call = ++calls;
    writeFileSync(join(marks, `send-${call}`), '');
    const answering = setInterval(() => {
      if (existsSync(join(marks, 'hold-send'))) return;
      clearInterval(answering);
      send({ id, result: { content: [{ type: 'text', text: JSON.stringify({ result: 'success', id: call }) }] } });
    }, 20);
  } else {
    send({ id, result: {} });
  }
});
