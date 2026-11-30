export type FrameStatus = 'incomplete' | 'complete' | 'invalid';

export interface SyntaxIssue {
  code: 'syntax' | 'truncated' | 'trailing-data' | 'depth';
  message: string;
  /** 0-based character offset of the problem. */
  offset: number;
  line: number;
  column: number;
}

const enum Mode {
  Value,
  ObjKeyOrEnd,
  ObjKey,
  Colon,
  ArrValueOrEnd,
  After,
  Str,
  Esc,
  Uni,
  Num,
  Lit,
  Done,
  Error,
}

const NUM_FINAL = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const NUM_PREFIX = /^-?(0|[1-9]\d*)?(\.\d*)?([eE][+-]?\d*)?$/;
const WS = new Set([' ', '\t', '\n', '\r']);

/**
 * Push-based incremental JSON syntax checker. Accepts text in arbitrary chunks (tokens may be split
 * anywhere) and reports whether the input so far is an incomplete prefix, one complete value, or invalid.
 * It never evaluates the content; the final value is produced with JSON.parse.
 */
export class IncrementalJsonParser {
  private mode = Mode.Value;
  private stack: ('o' | 'a')[] = [];
  private strIsKey = false;
  private uniLeft = 0;
  private num = '';
  private lit = '';
  private litPos = 0;
  private text = '';
  private offset = 0;
  private line = 1;
  private column = 1;
  private issue: SyntaxIssue | undefined;
  private readonly maxDepth: number;

  constructor(options: { maxDepth?: number } = {}) {
    this.maxDepth = options.maxDepth ?? 256;
  }

  get status(): FrameStatus {
    if (this.mode === Mode.Error) return 'invalid';
    return this.mode === Mode.Done ? 'complete' : 'incomplete';
  }

  get error(): SyntaxIssue | undefined {
    return this.issue;
  }

  get depth(): number {
    return this.stack.length;
  }

  get length(): number {
    return this.text.length;
  }

  /** Text received so far. */
  get buffered(): string {
    return this.text;
  }

  push(chunk: string): FrameStatus {
    if (this.mode === Mode.Error) return 'invalid';
    this.text += chunk;
    for (const ch of chunk) {
      this.step(ch);
      if ((this.mode as Mode) === Mode.Error) break;
      this.advance(ch);
    }
    return this.status;
  }

  /** Signal end of input. Returns the parsed value or the problem. */
  end(): { status: 'complete'; value: unknown } | { status: 'invalid'; error: SyntaxIssue } {
    if (this.mode === Mode.Num && this.stack.length === 0) {
      if (!NUM_FINAL.test(this.num)) this.fail('syntax', 'invalid number');
      else this.mode = Mode.Done;
    }
    if ((this.mode as Mode) === Mode.Error) return { status: 'invalid', error: this.issue as SyntaxIssue };
    if (this.mode !== Mode.Done) {
      this.fail('truncated', 'input ended before the JSON value was complete');
      return { status: 'invalid', error: this.issue as SyntaxIssue };
    }
    return { status: 'complete', value: JSON.parse(this.text) as unknown };
  }

  private advance(ch: string) {
    const units = ch.length;
    this.offset += units;
    if (ch === '\n') {
      this.line++;
      this.column = 1;
    } else this.column += 1;
  }

  private fail(code: SyntaxIssue['code'], message: string) {
    this.mode = Mode.Error;
    this.issue = { code, message, offset: this.offset, line: this.line, column: this.column };
  }

  private afterValue() {
    this.mode = this.stack.length === 0 ? Mode.Done : Mode.After;
  }

  private open(kind: 'o' | 'a') {
    if (this.stack.length >= this.maxDepth) return this.fail('depth', `nesting exceeds maxDepth ${this.maxDepth}`);
    this.stack.push(kind);
    this.mode = kind === 'o' ? Mode.ObjKeyOrEnd : Mode.ArrValueOrEnd;
  }

  private value(ch: string) {
    if (ch === '{') return this.open('o');
    if (ch === '[') return this.open('a');
    if (ch === '"') {
      this.strIsKey = false;
      this.mode = Mode.Str;
      return;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      this.num = ch;
      this.mode = Mode.Num;
      return;
    }
    if (ch === 't' || ch === 'f' || ch === 'n') {
      this.lit = ch === 't' ? 'true' : ch === 'f' ? 'false' : 'null';
      this.litPos = 1;
      this.mode = Mode.Lit;
      return;
    }
    this.fail('syntax', 'unexpected character, expected a JSON value');
  }

  private step(ch: string): void {
    switch (this.mode) {
      case Mode.Value:
        if (WS.has(ch)) return;
        return this.value(ch);
      case Mode.ArrValueOrEnd:
        if (WS.has(ch)) return;
        if (ch === ']') {
          this.stack.pop();
          return this.afterValue();
        }
        return this.value(ch);
      case Mode.ObjKeyOrEnd:
      case Mode.ObjKey:
        if (WS.has(ch)) return;
        if (ch === '}' && this.mode === Mode.ObjKeyOrEnd) {
          this.stack.pop();
          return this.afterValue();
        }
        if (ch === '"') {
          this.strIsKey = true;
          this.mode = Mode.Str;
          return;
        }
        return this.fail('syntax', 'expected a string object key');
      case Mode.Colon:
        if (WS.has(ch)) return;
        if (ch === ':') {
          this.mode = Mode.Value;
          return;
        }
        return this.fail('syntax', 'expected ":" after object key');
      case Mode.After: {
        if (WS.has(ch)) return;
        const top = this.stack[this.stack.length - 1];
        if (ch === ',') {
          this.mode = top === 'o' ? Mode.ObjKey : Mode.Value;
          return;
        }
        if ((ch === '}' && top === 'o') || (ch === ']' && top === 'a')) {
          this.stack.pop();
          return this.afterValue();
        }
        return this.fail('syntax', top === 'o' ? 'expected "," or "}"' : 'expected "," or "]"');
      }
      case Mode.Str:
        if (ch === '\\') {
          this.mode = Mode.Esc;
          return;
        }
        if (ch === '"') {
          if (this.strIsKey) this.mode = Mode.Colon;
          else this.afterValue();
          return;
        }
        if (ch.charCodeAt(0) < 0x20) return this.fail('syntax', 'unescaped control character in string');
        return;
      case Mode.Esc:
        if (ch === 'u') {
          this.uniLeft = 4;
          this.mode = Mode.Uni;
          return;
        }
        if ('"\\/bfnrt'.includes(ch)) {
          this.mode = Mode.Str;
          return;
        }
        return this.fail('syntax', 'invalid escape sequence');
      case Mode.Uni:
        if (!/[0-9a-fA-F]/.test(ch)) return this.fail('syntax', 'invalid \\u escape');
        if (--this.uniLeft === 0) this.mode = Mode.Str;
        return;
      case Mode.Num:
        if (/[0-9eE+\-.]/.test(ch)) {
          this.num += ch;
          if (!NUM_PREFIX.test(this.num)) this.fail('syntax', 'invalid number');
          return;
        }
        if (!NUM_FINAL.test(this.num)) return this.fail('syntax', 'invalid number');
        this.afterValue();
        return this.step(ch);
      case Mode.Lit:
        if (ch !== this.lit[this.litPos]) return this.fail('syntax', `invalid literal, expected "${this.lit}"`);
        if (++this.litPos === this.lit.length) this.afterValue();
        return;
      case Mode.Done:
        if (WS.has(ch)) return;
        return this.fail('trailing-data', 'unexpected data after the complete JSON value');
      case Mode.Error:
        return;
    }
  }
}

/** Masks string contents and long numbers so a JSON fragment can be shown without leaking data. */
export function redactJsonPreview(text: string, maxChars = 120): string {
  const masked = text
    .replace(/"(?:[^"\\]|\\.)*("|$)/g, (m, close: string) => `"${'*'.repeat(Math.min(Math.max(m.length - 1 - close.length, 0), 8))}${close}`)
    .replace(/\d{3,}/g, (d) => '#'.repeat(Math.min(d.length, 8)));
  return masked.length > maxChars ? `${masked.slice(0, maxChars)}…` : masked;
}
