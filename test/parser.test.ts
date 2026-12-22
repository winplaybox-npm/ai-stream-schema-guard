import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { IncrementalJsonParser, redactJsonPreview } from '../src/parser.js';

function feed(chunks: string[]) {
  const p = new IncrementalJsonParser();
  const statuses = chunks.map((c) => p.push(c));
  return { p, statuses, end: p.end() };
}

describe('IncrementalJsonParser', () => {
  it('distinguishes incomplete, complete and invalid', () => {
    const p = new IncrementalJsonParser();
    expect(p.push('{"a": [1, tr')).toBe('incomplete');
    expect(p.push('ue], "b": "x\\')).toBe('incomplete');
    expect(p.push('"y"}')).toBe('complete');
    expect(p.end()).toEqual({ status: 'complete', value: { a: [1, true], b: 'x"y' } });
    expect(new IncrementalJsonParser().push('{"a" 1}')).toBe('invalid');
  });

  it('handles every chunk boundary for a nested unicode document', () => {
    const text = JSON.stringify({ name: 'नमस्ते 👋', list: [1.5e3, -0.25, null, false, { 'k\n': '\u0001\\"' }], empty: {}, arr: [] });
    for (let i = 0; i <= text.length; i++) {
      const { end } = feed([text.slice(0, i), text.slice(i)]);
      expect(end).toEqual({ status: 'complete', value: JSON.parse(text) });
    }
  });

  it('property: any JSON split into random chunks parses to the same value', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.array(fc.nat(), { maxLength: 8 }), (value, cuts) => {
        const text = JSON.stringify(value, null, cuts.length % 2 ? 2 : undefined);
        const points = [...new Set(cuts.map((c) => c % (text.length + 1)))].sort((a, b) => a - b);
        const chunks: string[] = [];
        let prev = 0;
        for (const pt of points) {
          chunks.push(text.slice(prev, pt));
          prev = pt;
        }
        chunks.push(text.slice(prev));
        const { end } = feed(chunks);
        expect(end).toEqual({ status: 'complete', value: JSON.parse(text) });
      }),
      { numRuns: 300 },
    );
  });

  it('property: never accepts what JSON.parse rejects', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (text) => {
        let valid = true;
        try {
          JSON.parse(text);
        } catch {
          valid = false;
        }
        const { end } = feed([text]);
        expect(end.status === 'complete').toBe(valid);
      }),
      { numRuns: 1000 },
    );
  });

  it.each([
    ['{"a":1,}', 'syntax'],
    ['[1 2]', 'syntax'],
    ['{"a":01}', 'syntax'],
    ['"bad \\x"', 'syntax'],
    ['tru', 'truncated'],
    ['{"a":', 'truncated'],
    ['', 'truncated'],
    ['{} {}', 'trailing-data'],
    ['1 2', 'trailing-data'],
    ['"line\nbreak"', 'syntax'],
  ])('%j -> %s', (text, code) => {
    const { end } = feed([text]);
    expect(end.status === 'invalid' && end.error.code).toBe(code);
  });

  it('top-level numbers complete only at end', () => {
    const p = new IncrementalJsonParser();
    expect(p.push('12')).toBe('incomplete');
    expect(p.end()).toEqual({ status: 'complete', value: 12 });
  });

  it('reports position and depth limits', () => {
    const p = new IncrementalJsonParser();
    p.push('{\n  "a": ?');
    expect(p.error).toMatchObject({ code: 'syntax', line: 2, column: 8, offset: 9 });
    const deep = new IncrementalJsonParser({ maxDepth: 3 });
    expect(deep.push('[[[[')).toBe('invalid');
    expect(deep.error?.code).toBe('depth');
  });

  it('redacts previews', () => {
    expect(redactJsonPreview('{"password":"hunter2","n":1234567}')).toBe('{"********":"*******","*":#######}');
    expect(redactJsonPreview('{"open str')).toBe('{"********');
  });
});
