export const sendMessageSchema = {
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
