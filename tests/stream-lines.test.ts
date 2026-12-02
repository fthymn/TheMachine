import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ANTHROPIC_API_KEY = 'test';

/* eslint-disable @typescript-eslint/no-require-imports */
const { BaseRuntime } = require('../src/runtime/base.runtime') as {
  BaseRuntime: new (...args: never[]) => unknown;
};
const { env } = require('../src/config/env') as { env: { orchestration: { maxLineBytes: number } } };
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Drives `postLines` over chunks the test chooses, with no HTTP.
 *
 * The chunking IS the thing under test: three of the defects this file
 * covers only appear at a particular split, and one of them was a cap
 * whose value depended on how the provider framed its output rather than
 * on the data. A mock HTTP server cannot be made to split a line at an
 * arbitrary byte, so the body is supplied directly.
 */
function linesOf(chunks: Uint8Array[]): {
  run: () => Promise<string[]>;
  collect: () => Promise<{ yielded: string[]; refused: Error | undefined }>;
} {
  const runtime = Object.create(BaseRuntime.prototype) as {
    provider: string;
    post: () => Promise<unknown>;
    postLines: (u: string, b: unknown, h: Record<string, string>) => AsyncGenerator<string>;
  };
  runtime.provider = 'test';
  runtime.post = async () => ({
    response: {
      body: (async function* () {
        for (const chunk of chunks) yield chunk;
      })(),
    },
    touch: () => undefined,
    dispose: () => undefined,
  });

  return {
    run: async () => {
      const out: string[] = [];
      for await (const line of runtime.postLines('http://x', {}, {})) out.push(line);
      return out;
    },

    /**
     * Records each line AS IT IS YIELDED, then the rejection.
     *
     * `run()` cannot see a line that was yielded before the generator
     * threw — it awaits the whole thing, so the array is discarded with
     * the throw. A test built on it therefore cannot tell "refused" from
     * "yielded the over-ceiling line and then refused", which is the
     * difference the ceiling exists for. Measured: moving the check
     * after the yield left that test green.
     */
    collect: async () => {
      const yielded: string[] = [];
      let refused: Error | undefined;
      try {
        for await (const line of runtime.postLines('http://x', {}, {})) yielded.push(line);
      } catch (err) {
        refused = err as Error;
      }
      return { yielded, refused };
    },
  };
}

const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf-8'));

test('the stream line ceiling is measured in bytes, not UTF-16 code units', async () => {
  // A `maxLineBytes` compared against `carry.length` is a byte ceiling
  // measured in UTF-16 code units, so the real bound is whatever the text
  // is encoded in: about 2x looser for Turkish, 3x for CJK, and correct
  // only for ASCII — which is what a test written in English covers.
  //
  // Each script is checked for that reason. The assertion is on the
  // BYTE length of the longest line that gets through: at `.length` a
  // CJK line of `ceiling` characters is three times the ceiling in bytes
  // and was yielded.
  const ceiling = env.orchestration.maxLineBytes;

  for (const [script, char] of [
    ['ASCII', 'a'],
    ['Turkish', 'ş'],
    ['CJK', '一'],
    ['emoji', '😀'],
  ] as Array<[string, string]>) {
    const perChar = Buffer.byteLength(char, 'utf-8');
    // Comfortably over the ceiling in bytes, with no newline until the end.
    const chars = Math.ceil((ceiling * 1.5) / perChar);
    const { run } = linesOf([utf8(char.repeat(chars) + '\n')]);

    let lines: string[] = [];
    let refused: Error | undefined;
    try {
      lines = await run();
    } catch (err) {
      refused = err as Error;
    }

    assert.ok(refused, `${script}: a line of ${chars * perChar} bytes was not refused`);
    assert.match(refused.message, /exceeded/);
    for (const line of lines) {
      const bytes = Buffer.byteLength(line, 'utf-8');
      assert.ok(
        bytes <= ceiling,
        `${script}: yielded a ${bytes}-byte line against a ${ceiling}-byte ceiling ` +
          `(${(bytes / ceiling).toFixed(2)}x)`,
      );
    }
  }
});

test('an ordinary line is not refused because of how the provider chunked it', async () => {
  // The mirror, and the reason the fix is not just a unit change.
  //
  // Checking "the previous tail plus this whole chunk" against a PER-LINE
  // ceiling makes the verdict depend on framing: the same bytes pass or
  // fail according to where the provider flushed. Correcting the unit
  // without correcting the quantity made that worse, because the old
  // UTF-16 figure was 2–3x looser and had hidden it.
  const ceiling = env.orchestration.maxLineBytes;
  const line = 'ş'.repeat(Math.floor(ceiling / 4)); // well under the ceiling in bytes
  const payload = `${line}\n${line}\n${line}\n`;
  const bytes = Buffer.from(payload, 'utf-8');

  // Delivered in pieces small enough that several whole lines accumulate
  // inside one chunk, and in one piece, and byte by byte near a boundary.
  for (const size of [bytes.length, 64 * 1024, 997, 1]) {
    if (size === 1 && bytes.length > 200_000) continue; // keep the test quick
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += size) {
      chunks.push(new Uint8Array(bytes.subarray(i, i + size)));
    }
    const lines = await linesOf(chunks).run();
    assert.equal(lines.length, 3, `chunk size ${size}: expected 3 lines, got ${lines.length}`);
    assert.deepEqual(new Set(lines), new Set([line]), `chunk size ${size}: content changed`);
  }
});

test('a character split across the final chunk boundary is not lost', async () => {
  // The decoder holds the leading bytes of a split character, so the tail
  // is `carry + decoder.decode()`, and those flushed bytes count toward
  // the ceiling like any others. Flushing without counting them is a hole
  // in the bound; counting without flushing drops the last line.
  // Two fixtures, because the first two attempts at this test were both
  // vacuous, for different reasons.
  //
  // (1) A character split across an INTERIOR chunk boundary. The first
  // attempt cut two bytes from the end of "… son", which falls between
  // `o` and `n` — two ASCII characters, so nothing was split at all.
  const text = 'şş一 son 😀';
  const bytes = Buffer.from(`ilk\n${text}`, 'utf-8');
  const cut = bytes.length - 2; // inside the trailing 4-byte emoji
  assert.notEqual(
    new TextDecoder().decode(bytes.subarray(0, cut), { stream: true }).at(-1),
    text.at(-1),
    'the cut must fall inside the final character, or nothing is being tested',
  );
  assert.deepEqual(
    await linesOf([
      new Uint8Array(bytes.subarray(0, cut)),
      new Uint8Array(bytes.subarray(cut)),
    ]).run(),
    ['ilk', text],
  );

  // (2) A stream that ENDS mid-character, which is the only case the
  // flush decides — and the second attempt still did not discriminate,
  // because when a later chunk completes the character the streaming
  // decode emits it and the flush returns the empty string. The bytes
  // have to be dangling at the end of the stream with nothing after
  // them. Flushed, they surface as U+FFFD; unflushed, a provider's bytes
  // disappear with no error and no log.
  const dangling = Buffer.from('😀', 'utf-8').subarray(0, 2);
  assert.equal(
    new TextDecoder().decode(dangling, { stream: true }),
    '',
    'the fixture must leave bytes inside the decoder',
  );
  assert.deepEqual(await linesOf([utf8('ilk\n'), new Uint8Array(dangling)]).run(), [
    'ilk',
    '�',
  ]);
});

test('scanning a stream for newlines is linear in its length, not quadratic', async () => {
  // `carry.split('\n')` rescans every byte already held on every chunk,
  // which is quadratic in the length of one long line and blocks the
  // event loop — the orchestrator's dispatch, every SSE subscriber and
  // every timer with it.
  //
  // EVERY scanning primitive is counted, not the ones this
  // implementation happens to use: the equivalent test elsewhere in this
  // repository's history was green against a restored `split` because
  // `split` was not on its list. The budget admits any implementation of
  // the right complexity class.
  const chunkChars = 512;
  const chunks = 400;
  const inputChars = chunkChars * chunks;
  const body = Array.from({ length: chunks }, () => utf8('a'.repeat(chunkChars)));

  const realByteLength = Buffer.byteLength;
  const realIndexOf = String.prototype.indexOf;
  const realSplit = String.prototype.split;
  const realSlice = String.prototype.slice;
  let examined = 0;

  (Buffer as { byteLength: typeof Buffer.byteLength }).byteLength = ((
    value: string,
    encoding?: BufferEncoding,
  ) => {
    if (typeof value === 'string') examined += value.length;
    return realByteLength(value, encoding);
  }) as typeof Buffer.byteLength;
  String.prototype.indexOf = function (this: string, search: string, from?: number): number {
    examined += Math.max(0, this.length - (from ?? 0));
    return realIndexOf.call(this, search, from);
  };
  String.prototype.split = function (this: string, ...args: unknown[]): string[] {
    examined += this.length;
    return (realSplit as (...a: unknown[]) => string[]).apply(this, args);
  };
  String.prototype.slice = function (this: string, ...args: unknown[]): string {
    const out = (realSlice as (...a: unknown[]) => string).apply(this, args);
    examined += out.length;
    return out;
  };

  try {
    await linesOf(body).run();
  } finally {
    (Buffer as { byteLength: typeof Buffer.byteLength }).byteLength = realByteLength;
    String.prototype.indexOf = realIndexOf;
    String.prototype.split = realSplit;
    String.prototype.slice = realSlice;
  }

  // The quadratic version examined about chunks/2 x input — roughly 40
  // million characters here against 204,800 of input.
  assert.ok(
    examined <= inputChars * 6,
    `examined ${examined} characters for ${inputChars} of input ` +
      `(${(examined / inputChars).toFixed(2)}x); the scan is not linear`,
  );
});

test('an over-ceiling line is refused rather than yielded', async () => {
  // The accounting defect this guards is subtle and was shipped twice: a
  // counter that adds raw input bytes and subtracts decoded lengths
  // drifts every time the two disagree — one invalid byte decodes to
  // U+FFFD, three bytes, so each one subtracts two more than it added —
  // and because nothing re-measures the state, the error accumulates
  // across completed lines without limit until an over-ceiling line is
  // yielded. That is the exact outcome the cap exists to prevent, so the
  // assertion is that NOTHING over the ceiling comes out, not merely
  // that something was refused.
  //
  // Invalid bytes are the input that makes the two measurements disagree,
  // so they are what this feeds: raw `Buffer`s, because
  // `Buffer.from('ÿ', 'utf-8')` is two VALID bytes and a test
  // written that way never produces the condition.
  const ceiling = env.orchestration.maxLineBytes;
  const primed = 48;
  const chunks: Uint8Array[] = [];

  // Many short lines, each carrying invalid bytes, then one long line.
  for (let i = 0; i < primed; i++) {
    chunks.push(new Uint8Array([0xff, 0xfe, 0xff, 0x0a]));
  }
  // The over-ceiling line must be COMPLETED inside a chunk, with a short
  // tail after it. The first version of this test put the newline in a
  // later chunk, so the retained-tail check fired at the end of the
  // first chunk and the per-line check never ran — which is why moving
  // the per-line check to after the yield left this test green.
  const long = Buffer.alloc(Math.floor(ceiling * 1.2), 0x61);
  chunks.push(new Uint8Array(Buffer.concat([long, Buffer.from('\nkısa', 'utf-8')])));

  const { yielded, refused } = await linesOf(chunks).collect();

  assert.ok(refused, 'the over-ceiling line must be refused');
  for (const line of yielded) {
    const bytes = Buffer.byteLength(line, 'utf-8');
    assert.ok(
      bytes <= ceiling,
      `a ${bytes}-byte line was yielded against a ${ceiling}-byte ceiling after ` +
        `${primed} primed lines (${(bytes / ceiling).toFixed(2)}x)`,
    );
  }
});

test('the retained-tail bound does not drift across completed lines', async () => {
  // The accumulator is maintained by addition and subtraction and nothing
  // ever re-measures it, so both sides have to take their figure from the
  // same representation. Adding RAW input bytes while subtracting DECODED
  // lengths drifts every time the two disagree, and invalid bytes are
  // exactly where they disagree: `0xff 0xfe 0xff` is four raw bytes with
  // its newline and decodes to three U+FFFD characters — nine bytes, ten
  // with the newline — so each completed line leaves the counter six
  // bytes further from the truth, without limit.
  //
  // This test exists because the obvious version does not discriminate:
  // the PER-LINE ceiling is checked against the line's own byte length,
  // which no accumulator drift can affect, so a test that only drives a
  // long line stays green with the counter broken. The tail bound is the
  // one quantity the accumulator governs, so the tail is what this
  // drives, after priming the drift with many short invalid-byte lines.
  //
  // The drift is in the LOOSENING direction (the counter runs low), so the
  // broken version lets a newline-free tail grow past the ceiling and
  // then yields it as a line.
  const ceiling = env.orchestration.maxLineBytes;
  const primed = 2000;
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < primed; i++) chunks.push(new Uint8Array([0xff, 0xfe, 0xff, 0x0a]));

  // Over the ceiling, by less than the primed drift (6 bytes a line), and
  // with NO trailing newline — this is a tail, not a line.
  const overBy = 5000;
  assert.ok(overBy < primed * 6, 'the primed drift must be able to hide the overshoot');
  chunks.push(new Uint8Array(Buffer.alloc(ceiling + overBy, 0x61)));

  const { yielded, refused } = await linesOf(chunks).collect();

  assert.ok(
    refused,
    `a ${ceiling + overBy}-byte tail was accepted against a ${ceiling}-byte ceiling ` +
      `after ${primed} primed lines`,
  );
  for (const line of yielded) {
    const bytes = Buffer.byteLength(line, 'utf-8');
    assert.ok(
      bytes <= ceiling,
      `a ${bytes}-byte line was yielded (${(bytes / ceiling).toFixed(2)}x the ceiling)`,
    );
  }
});
