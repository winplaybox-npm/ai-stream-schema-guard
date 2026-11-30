# ai-stream-schema-guard

[![CI](https://github.com/winplaybox-npm/ai-stream-schema-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/winplaybox-npm/ai-stream-schema-guard/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/ai-stream-schema-guard.svg)](https://www.npmjs.com/package/ai-stream-schema-guard)

Validate streamed structured output from LLMs before trusting it. An incremental JSON framer tells you whether the stream so far is **incomplete**, **complete** or **invalid**; the completed value is then checked with your validator (zod, valibot, a plain function...). Limits, `AbortSignal`, timeouts and iterator cleanup are built in. Provider-neutral, zero dependencies.

## Install

```sh
npm install ai-stream-schema-guard
```

## Usage

```ts
import { guardStream } from 'ai-stream-schema-guard';
import { z } from 'zod';

const Answer = z.object({ answer: z.string(), confidence: z.number().min(0).max(1) });

const result = await guardStream(textChunks, {
  validate: Answer,         // zod-like safeParse/parse, or (v) => ({ ok, value | issues })
  signal: controller.signal,
  timeoutMs: 30_000,
  maxChars: 200_000,
  maxDepth: 32,
  onProgress: ({ chars, frame }) => updateSpinner(chars, frame),
});

switch (result.status) {
  case 'complete':       use(result.value); break;                 // typed as z.infer<typeof Answer>
  case 'invalid':        log(result.reason.code); break;           // syntax | truncated | trailing-data | validation | stream-error
  case 'cancelled':      break;                                    // cause: 'abort' | 'timeout'
  case 'limit-exceeded': break;                                    // limit: 'chars' | 'depth'
}
```

`textChunks` is any `AsyncIterable` or `Iterable` of `string` or `Uint8Array` (UTF-8 is decoded incrementally, multi-byte characters may be split across chunks). Use `guardEvents()` for an async generator of `progress` events followed by one `result`, or `guardText()` for buffered text.

### Provider adapter example

Adapters only turn a provider stream into text chunks; no SDK is a dependency.

```ts
// OpenAI Chat Completions streaming
async function* openAiText(stream: AsyncIterable<{ choices: { delta?: { content?: string | null } }[] }>) {
  for await (const event of stream) {
    const text = event.choices[0]?.delta?.content;
    if (text) yield text;
  }
}

// Anthropic Messages streaming
async function* anthropicText(stream: AsyncIterable<{ type: string; delta?: { type: string; text?: string } }>) {
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) yield event.delta.text;
  }
}

const result = await guardStream(openAiText(await client.chat.completions.create({ ...req, stream: true })), { validate: Answer });
```

Generators like these forward `return()` to the provider stream, so cancellation also stops the HTTP response.

## Behaviour

- **Fail closed.** Truncated streams, malformed JSON, data after the value (e.g. "Sure! Anything else?"), invalid UTF-8, oversized or too-deep input and source errors all produce typed non-`complete` results. `guardStream` does not throw for stream content.
- **Early exit.** Syntax errors and limits stop reading immediately. `stopOnComplete: true` stops once a full value is seen instead of checking for trailing data.
- **Cleanup.** The source iterator's `return()` is called on completion, abort, timeout, limits and errors.
- **No logging.** Nothing is logged. Results contain no stream content unless you set `diagnostics: true`, which adds a `preview` with string contents and long numbers masked.
- `IncrementalJsonParser` is exported for custom pipelines (`push(chunk)` → status, `end()` → value or error with offset/line/column).

## Security limitations

- Syntactic validity and schema validity do **not** mean the content is true, safe or what you asked for. Models can return well-formed, schema-valid, wrong or malicious data.
- Treat validated output as untrusted user input: never `eval` it, never execute it as code or shell commands, never treat it as instructions, and escape it before rendering HTML. This package never executes or interprets content.
- Prompt-injected content can still be schema-valid; apply business rules after validation.
- Validator error messages may include content from the model; do not log them blindly.

## License

MIT
