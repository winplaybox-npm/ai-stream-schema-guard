import { IncrementalJsonParser, redactJsonPreview, type SyntaxIssue } from './parser.js';

export { IncrementalJsonParser, redactJsonPreview, type FrameStatus, type SyntaxIssue } from './parser.js';

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: readonly string[] };

/**
 * A validator adapter: a function returning ValidationResult, or any schema object with
 * `safeParse` (zod, valibot adapters...) or `parse` that throws.
 */
export type Validator<T> =
  | ((value: unknown) => ValidationResult<T>)
  | { safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown } }
  | { parse(value: unknown): T };

export type StreamChunk = string | Uint8Array;

export interface GuardOptions<T> {
  validate: Validator<T>;
  signal?: AbortSignal;
  /** Overall deadline for the whole stream. */
  timeoutMs?: number;
  /** Maximum decoded characters. Default 1_000_000. */
  maxChars?: number;
  /** Maximum JSON nesting depth. Default 64. */
  maxDepth?: number;
  /** Stop reading as soon as a complete value is seen, without checking for trailing data. Default false. */
  stopOnComplete?: boolean;
  /** Opt in to a redacted excerpt (string contents masked) in invalid results. Off by default. */
  diagnostics?: boolean | { previewChars?: number };
}

export interface Progress {
  chars: number;
  chunks: number;
  depth: number;
  frame: 'incomplete' | 'complete';
}

export type InvalidReason =
  | { code: 'syntax' | 'truncated' | 'trailing-data'; message: string; offset: number; line: number; column: number }
  | { code: 'validation'; message: string; issues: readonly string[] }
  | { code: 'stream-error'; message: string; cause: unknown };

export type GuardResult<T> =
  | { status: 'complete'; value: T; chars: number }
  | { status: 'invalid'; reason: InvalidReason; chars: number; preview?: string }
  | { status: 'cancelled'; cause: 'abort' | 'timeout'; chars: number }
  | { status: 'limit-exceeded'; limit: 'chars' | 'depth'; max: number; chars: number };

export type GuardEvent<T> = { type: 'progress'; progress: Progress } | ({ type: 'result' } & { result: GuardResult<T> });

function runValidator<T>(validator: Validator<T>, value: unknown): ValidationResult<T> {
  if (typeof validator === 'function') return validator(value);
  if ('safeParse' in validator) {
    const r = validator.safeParse(value);
    if (r.success) return { ok: true, value: r.data };
    const issues = (r.error as { issues?: { path?: unknown[]; message?: string }[] })?.issues;
    return { ok: false, issues: issues?.map((i) => `${(i.path ?? []).join('.') || '(root)'}: ${i.message ?? 'invalid'}`) ?? ['validation failed'] };
  }
  try {
    return { ok: true, value: validator.parse(value) };
  } catch (e) {
    return { ok: false, issues: [e instanceof Error ? e.message : 'validation failed'] };
  }
}

const STOP = Symbol('stop');

/**
 * Consume a stream of text (or UTF-8 bytes) and yield progress events followed by exactly one result.
 * The iterator of `source` is released (via `return()`) on completion, abort, timeout, limits and errors.
 */
export async function* guardEvents<T>(source: AsyncIterable<StreamChunk> | Iterable<StreamChunk>, options: GuardOptions<T>): AsyncGenerator<GuardEvent<T>, void, undefined> {
  const maxChars = options.maxChars ?? 1_000_000;
  const maxDepth = options.maxDepth ?? 64;
  const parser = new IncrementalJsonParser({ maxDepth });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const iterator: AsyncIterator<StreamChunk> | Iterator<StreamChunk> =
    Symbol.asyncIterator in source ? (source as AsyncIterable<StreamChunk>)[Symbol.asyncIterator]() : (source as Iterable<StreamChunk>)[Symbol.iterator]();
  let chunks = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const r = iterator.return?.();
      if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(undefined, () => {});
    } catch {
      /* ignore */
    }
  };

  let stopCause: 'abort' | 'timeout' | undefined;
  let wake: ((v: typeof STOP) => void) | undefined;
  const stopped = new Promise<typeof STOP>((resolve) => (wake = resolve));
  const stop = (cause: 'abort' | 'timeout') => {
    stopCause ??= cause;
    wake?.(STOP);
  };
  const onAbort = () => stop('abort');
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) stop('abort');
  const timer = options.timeoutMs !== undefined ? setTimeout(() => stop('timeout'), options.timeoutMs) : undefined;

  const preview = () => {
    if (!options.diagnostics) return {};
    const n = typeof options.diagnostics === 'object' ? options.diagnostics.previewChars : undefined;
    return { preview: redactJsonPreview(parser.buffered, n) };
  };
  const syntaxResult = (e: SyntaxIssue): GuardResult<T> =>
    e.code === 'depth'
      ? { status: 'limit-exceeded', limit: 'depth', max: maxDepth, chars: parser.length }
      : { status: 'invalid', reason: { code: e.code, message: e.message, offset: e.offset, line: e.line, column: e.column }, chars: parser.length, ...preview() };

  try {
    for (;;) {
      if (stopCause) {
        yield { type: 'result', result: { status: 'cancelled', cause: stopCause, chars: parser.length } };
        return;
      }
      let step: IteratorResult<StreamChunk> | typeof STOP;
      try {
        step = await Promise.race([Promise.resolve(iterator.next()), stopped]);
      } catch (cause) {
        released = true;
        yield { type: 'result', result: { status: 'invalid', reason: { code: 'stream-error', message: 'the source stream failed', cause }, chars: parser.length } };
        return;
      }
      if (step === STOP) continue;
      let text: string;
      if (step.done) {
        released = true;
        try {
          text = decoder.decode();
        } catch {
          yield { type: 'result', result: { status: 'invalid', reason: { code: 'syntax', message: 'stream ended inside a UTF-8 sequence', offset: parser.length, line: 0, column: 0 }, chars: parser.length } };
          return;
        }
      } else {
        chunks++;
        try {
          text = typeof step.value === 'string' ? step.value : decoder.decode(step.value, { stream: true });
        } catch {
          yield { type: 'result', result: { status: 'invalid', reason: { code: 'syntax', message: 'invalid UTF-8 in byte stream', offset: parser.length, line: 0, column: 0 }, chars: parser.length } };
          return;
        }
      }
      if (parser.length + text.length > maxChars) {
        yield { type: 'result', result: { status: 'limit-exceeded', limit: 'chars', max: maxChars, chars: parser.length + text.length } };
        return;
      }
      const frame = parser.push(text);
      if (frame === 'invalid') {
        yield { type: 'result', result: syntaxResult(parser.error as SyntaxIssue) };
        return;
      }
      if (!step.done) yield { type: 'progress', progress: { chars: parser.length, chunks, depth: parser.depth, frame } };
      if (step.done || (frame === 'complete' && options.stopOnComplete)) {
        const ended = parser.end();
        if (ended.status === 'invalid') {
          yield { type: 'result', result: syntaxResult(ended.error) };
          return;
        }
        const v = runValidator(options.validate, ended.value);
        yield {
          type: 'result',
          result: v.ok
            ? { status: 'complete', value: v.value, chars: parser.length }
            : { status: 'invalid', reason: { code: 'validation', message: 'value did not pass validation', issues: v.issues }, chars: parser.length, ...preview() },
        };
        return;
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    release();
  }
}

/** Consume the stream and resolve with a single typed result. Never throws for stream content problems. */
export async function guardStream<T>(source: AsyncIterable<StreamChunk> | Iterable<StreamChunk>, options: GuardOptions<T> & { onProgress?: (p: Progress) => void }): Promise<GuardResult<T>> {
  for await (const event of guardEvents(source, options)) {
    if (event.type === 'progress') options.onProgress?.(event.progress);
    else return event.result;
  }
  /* c8 ignore next */
  throw new Error('unreachable');
}

/** Validate a complete, already-buffered text with the same rules. */
export function guardText<T>(text: string, options: Omit<GuardOptions<T>, 'signal' | 'timeoutMs' | 'stopOnComplete'>): Promise<GuardResult<T>> {
  return guardStream([text], options);
}
