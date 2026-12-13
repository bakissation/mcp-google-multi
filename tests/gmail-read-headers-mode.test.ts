import { describe, it, expect } from 'vitest';
import { toolHarness, parseResult } from './_tool-harness.js';

function metaResponseFor(id: string) {
  return {
    id,
    threadId: `t-${id}`,
    labelIds: ['INBOX'],
    payload: {
      headers: [
        { name: 'Subject', value: `subject-${id}` },
        { name: 'From', value: 'alice@example.com' },
      ],
    },
  };
}

function idFromUrl(url: string): string {
  return url.split('/messages/').pop() ?? '';
}

describe('gmail_read headers metadata mode', () => {
  it('fetches format=metadata with the requested metadataHeaders', async () => {
    const h = toolHarness({
      requestImpl: async (req) => {
        expect(req.params).toMatchObject({ format: 'metadata', metadataHeaders: ['Subject', 'From'] });
        return { data: metaResponseFor('m1'), headers: new Headers(), status: 200 };
      },
    });
    await h.call('gmail_read', { account: 'test', messageId: 'm1', headers: ['Subject', 'From'] });
  });

  it('returns only id, threadId, labelIds and the requested headers (no body)', async () => {
    const h = toolHarness({ respond: (req) => metaResponseFor(idFromUrl(req.url)) });
    const res = await h.call('gmail_read', { account: 'test', messageId: 'm1', headers: ['Subject', 'From'] });
    const out = parseResult(res);
    expect(out).toEqual({
      id: 'm1',
      threadId: 't-m1',
      labelIds: ['INBOX'],
      headers: { Subject: 'subject-m1', From: 'alice@example.com' },
    });
  });

  it('falls back to a full body read when headers is omitted', async () => {
    const h = toolHarness({
      respond: () => ({
        id: 'm1',
        threadId: 't1',
        payload: { mimeType: 'text/plain', body: { data: Buffer.from('hi').toString('base64url') }, headers: [] },
      }),
    });
    const res = await h.call('gmail_read', { account: 'test', messageId: 'm1' });
    const out = parseResult(res);
    expect(out.body).toBe('hi');
  });
});

describe('gmail_read_batch headers metadata mode', () => {
  it('reads each id in metadata mode, returning labelIds and the requested headers', async () => {
    const h = toolHarness({ respond: (req) => metaResponseFor(idFromUrl(req.url)) });
    const res = await h.call('gmail_read_batch', { account: 'test', ids: ['m1', 'm2'], headers: ['Subject'] });
    const out = parseResult(res);
    expect(out[0]).toEqual({ id: 'm1', threadId: 't-m1', labelIds: ['INBOX'], headers: { Subject: 'subject-m1' } });
    expect(out[1]).toEqual({ id: 'm2', threadId: 't-m2', labelIds: ['INBOX'], headers: { Subject: 'subject-m2' } });
    expect(out[2]).toMatchObject({ counts: { ok: 2, failed: 0 } });
  });

  it('does not decode bodies in metadata mode', async () => {
    const h = toolHarness({ respond: (req) => metaResponseFor(idFromUrl(req.url)) });
    const res = await h.call('gmail_read_batch', { account: 'test', ids: ['m1'], headers: ['Subject'] });
    const out = parseResult(res);
    expect(out[0]).not.toHaveProperty('body');
  });
});

describe('gmail read tools on a message without a payload', () => {
  const bare = (id: string) => ({ id, threadId: `t-${id}`, labelIds: ['DRAFT'] });

  it('gmail_read returns a normal result with no attachments', async () => {
    const h = toolHarness({ respond: (req) => bare(idFromUrl(req.url)) });
    const res = await h.call('gmail_read', { account: 'test', messageId: 'm1' });
    expect(res.isError).toBeFalsy();
    expect(parseResult(res)).toMatchObject({ id: 'm1', body: '', attachments: [] });
  });

  it('gmail_read_batch reads the message instead of reporting an error entry', async () => {
    const h = toolHarness({ respond: (req) => bare(idFromUrl(req.url)) });
    const res = await h.call('gmail_read_batch', { account: 'test', ids: ['m1'] });
    const out = parseResult(res);
    expect(out[0]).toMatchObject({ id: 'm1', attachments: [] });
    expect(out[0]).not.toHaveProperty('error');
    expect(out[1]).toMatchObject({ counts: { ok: 1, failed: 0 } });
  });

  it('gmail_read_thread returns the message with no attachments', async () => {
    const h = toolHarness({ respond: () => ({ id: 't1', messages: [bare('m1')] }) });
    const res = await h.call('gmail_read_thread', { account: 'test', threadId: 't1' });
    expect(res.isError).toBeFalsy();
    expect(parseResult(res)[0]).toMatchObject({ id: 'm1', attachments: [] });
  });
});
