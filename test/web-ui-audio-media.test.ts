import { describe, test, expect } from 'bun:test';
import { isServedMediaType, toWireEntry } from '../src/modules/web-ui-module.js';
import { buildMediaBlock } from '../src/web/panel-data.js';

const CLIP = Buffer.from('OggS fake voice message').toString('base64');

/** A panel app holding one agent whose context has one message, `m1`. */
function appWith(content: unknown[]) {
  const cm = {
    getMessage: (id: string) => (id === 'm1' ? { content } : null),
    getMessageCount: () => 1,
    getMessageWindow: () => ({ startIndex: 0, messages: [{ id: 'm1', content }] }),
  };
  return { framework: { getAgent: (name: string) => (name === 'Otto' ? { getContextManager: () => cm } : undefined) } } as never;
}

describe('audio in the web UI', () => {
  test('images and audio are served at /media/; other media is not', () => {
    expect(isServedMediaType('image/png')).toBe(true);
    expect(isServedMediaType('audio/ogg')).toBe(true);
    expect(isServedMediaType('video/mp4')).toBe(false);
    expect(isServedMediaType('application/pdf')).toBe(false);
  });

  test("an audio block in a stored message gets a ref the player can load; a video block doesn't", () => {
    const entry = toWireEntry({
      id: 'm1',
      participant: 'helen',
      content: [
        { type: 'text', text: "let's try again" },
        { type: 'audio', source: { type: 'base64', data: CLIP, mediaType: 'audio/ogg' } },
        { type: 'video', source: { type: 'base64', data: CLIP, mediaType: 'video/mp4' } },
      ],
    } as never, 0);
    const media = entry.blocks.filter((b) => b.kind === 'media');
    expect(media).toEqual([
      { kind: 'media', mediaType: 'audio/ogg', ref: 'm1/1' },
      { kind: 'media', mediaType: 'video/mp4' },
    ]);
  });

  test('buildMediaBlock serves an inline audio clip', () => {
    const app = appWith([{ type: 'audio', source: { type: 'base64', data: CLIP, mediaType: 'audio/ogg' } }]);
    expect(buildMediaBlock(app, 'Otto', { messageId: 'm1', path: '0' })).toEqual({ mediaType: 'audio/ogg', base64: CLIP });
  });

  test("buildMediaBlock refuses an audio block whose type isn't audio, and still refuses what isn't image or audio", () => {
    const mislabelled = appWith([{ type: 'audio', source: { type: 'base64', data: CLIP, mediaType: 'text/html' } }]);
    expect(() => buildMediaBlock(mislabelled, 'Otto', { messageId: 'm1', path: '0' })).toThrow(/not an audio media type: text\/html/);
    const document = appWith([{ type: 'document', source: { type: 'base64', data: CLIP, mediaType: 'application/pdf' } }]);
    expect(() => buildMediaBlock(document, 'Otto', { messageId: 'm1', path: '0' })).toThrow(/no image or audio block at 0/);
  });
});
