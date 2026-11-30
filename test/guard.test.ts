import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { guardEvents, guardStream, guardText, type ValidationResult } from '../src/index.js';

const Answer = z.object({ answer: z.string(), confidence: z.number().min(0).max(1) });

async function* chunked(text: string, size = 3, delay = 0) {
  for (let i = 0; i < text.length; i += size) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    yield text.slice(i, i + size);
  }
}

function tracked(chunks: (string | Uint8Array)[], hang = false) {
  const state = { returned: false, pulled: 0 };
  const iterable: AsyncIterable<string | Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (state.pulled < chunks.length) return Promise.resolve({ done: false, value: chunks[state.pulled++] as string });
          return hang ? new Promise<never>(() => {}) : Promise.resolve({ done: true, value: undefined });
        },
        return: () => {
          state.returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  return { iterable, state };
}

describe('guardStream', () => {
  it('validates the completed value with a zod schema', async () => {
    const progress = vi.fn();
    const r = await guardStream(chunked('{"answer":"42","confidence":0.9}'), { validate: Answer, onProgress: progress });
    expect(r).toEqual({ status: 'complete', value: { answer: '42', confidence: 0.9 }, chars: 32 });
    expect(progress).toHaveBeenCalled();
    expect(progress.mock.calls.at(-1)?.[0]).toMatchObject({ frame: 'complete', depth: 0 });
  });

  it('reports validator failures as typed issues', async () => {
    const r = await guardText('{"answer":"42","confidence":7}', { validate: Answer });
    expect(r.status).toBe('invalid');
    expect(r.status === 'invalid' && r.reason.code === 'validation' && r.reason.issues[0]).toMatch(/^confidence:/);
  });

  it('supports function and parse() validators', async () => {
    const fn = (v: unknown): ValidationResult<number> => (typeof v === 'number' ? { ok: true, value: v } : { ok: false, issues: ['not a number'] });
    expect(await guardText('5', { validate: fn })).toMatchObject({ status: 'complete', value: 5 });
    expect(await guardText('"x"', { validate: fn })).toMatchObject({ status: 'invalid', reason: { code: 'validation', issues: ['not a number'] } });
    const thrower = { parse: (v: unknown) => { if (v !== true) throw new Error('want true'); return true; } };
    expect(await guardText('false', { validate: thrower })).toMatchObject({ status: 'invalid', reason: { issues: ['want true'] } });
  });

  it('decodes UTF-8 split across byte chunks', async () => {
    const bytes = new TextEncoder().encode('{"answer":"héllo 👋 नमस्ते","confidence":1}');
    const chunks = Array.from({ length: bytes.length }, (_, i) => bytes.slice(i, i + 1));
    const r = await guardStream(chunks, { validate: Answer });
    expect(r).toMatchObject({ status: 'complete', value: { answer: 'héllo 👋 नमस्ते' } });
    const bad = await guardStream([new Uint8Array([0x7b, 0xff])], { validate: Answer });
    expect(bad).toMatchObject({ status: 'invalid', reason: { code: 'syntax' } });
    const cut = await guardStream([new Uint8Array([0x22, 0xf0, 0x9f])], { validate: Answer });
    expect(cut.status).toBe('invalid');
  });

  it('fails closed on truncated, malformed and trailing data, releasing the iterator', async () => {
    const t = tracked(['{"answer":"4']);
    expect(await guardStream(t.iterable, { validate: Answer })).toMatchObject({ status: 'invalid', reason: { code: 'truncated' } });
    const m = tracked(['{"answer" "x"}', 'more']);
    expect(await guardStream(m.iterable, { validate: Answer })).toMatchObject({ status: 'invalid', reason: { code: 'syntax', offset: 10 } });
    expect(m.state.returned).toBe(true);
    expect(m.state.pulled).toBe(1);
    expect(await guardText('{"answer":"a","confidence":1} Sure! Anything else?', { validate: Answer })).toMatchObject({ reason: { code: 'trailing-data' } });
  });

  it('stopOnComplete stops reading early', async () => {
    const t = tracked(['{"answer":"a","confidence":1}', ' trailing chatter']);
    expect(await guardStream(t.iterable, { validate: Answer, stopOnComplete: true })).toMatchObject({ status: 'complete' });
    expect(t.state.pulled).toBe(1);
    expect(t.state.returned).toBe(true);
  });

  it('enforces character and depth limits', async () => {
    const t = tracked(['[1,', '2,3,4,5,6,7]']);
    expect(await guardStream(t.iterable, { validate: Answer, maxChars: 8 })).toEqual({ status: 'limit-exceeded', limit: 'chars', max: 8, chars: 15 });
    expect(t.state.returned).toBe(true);
    expect(await guardText('[[[[1]]]]', { validate: Answer, maxDepth: 3 })).toMatchObject({ status: 'limit-exceeded', limit: 'depth', max: 3 });
  });

  it('abort stops consumption of a hanging stream and releases it', async () => {
    const t = tracked(['{"answer":'], true);
    const c = new AbortController();
    const p = guardStream(t.iterable, { validate: Answer, signal: c.signal });
    await new Promise((r) => setTimeout(r, 5));
    c.abort();
    expect(await p).toEqual({ status: 'cancelled', cause: 'abort', chars: 10 });
    expect(t.state.returned).toBe(true);
    const pre = new AbortController();
    pre.abort();
    expect(await guardText('1', { validate: Answer, signal: pre.signal } as never)).toMatchObject({ status: 'cancelled' });
  });

  it('times out', async () => {
    const t = tracked([], true);
    expect(await guardStream(t.iterable, { validate: Answer, timeoutMs: 10 })).toMatchObject({ status: 'cancelled', cause: 'timeout' });
    expect(t.state.returned).toBe(true);
  });

  it('turns source errors into a typed result', async () => {
    async function* broken() {
      yield '{"a":';
      throw new Error('socket closed');
    }
    const r = await guardStream(broken(), { validate: Answer });
    expect(r).toMatchObject({ status: 'invalid', reason: { code: 'stream-error' } });
  });

  it('does not include content unless diagnostics are enabled, and then only redacted', async () => {
    const text = '{"answer":"my secret ssn 123-45-6789","confidence":2}';
    const plain = await guardText(text, { validate: Answer });
    expect(JSON.stringify(plain)).not.toContain('secret');
    const diag = await guardText(text, { validate: Answer, diagnostics: true });
    expect(diag.status === 'invalid' && diag.preview).toBe('{"******":"********","********":2}');
  });

  it('guardEvents yields progress then exactly one result', async () => {
    const types: string[] = [];
    for await (const e of guardEvents(chunked('[1,2]', 1), { validate: (v) => ({ ok: true, value: v }) })) types.push(e.type);
    expect(types).toEqual(['progress', 'progress', 'progress', 'progress', 'progress', 'result']);
  });
});
