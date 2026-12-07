/**
 * Comment stripping for tests that assert things about source text.
 *
 * Structural tests grep source for shapes — "the token appears in
 * exactly one query string", "these are the routes the console calls".
 * Every one of them is wrong if a comment counts, and comments in this
 * repository tend to be long and to quote the very constructs the test
 * is counting, because they explain why the construct is there. Two
 * defects have come from exactly that: a mutation script aborted on a
 * post-assertion that matched `O_NOFOLLOW` in a comment, and the first
 * version of `web.test.ts` counted a mention of the token inside the
 * block that explains why the token is NOT in the clip URL.
 *
 * This is deliberately not a parser. It cannot see the difference
 * between `//` opening a comment and `//` inside a string literal, so
 * `'https://example.com'` would be truncated at the slashes. That is
 * safe here for exactly one reason: `web.test.ts` asserts that no file
 * under `web/` contains `http://` or `https://` at all, because the
 * console must load with no network beyond its own origin. The
 * precondition this stripper needs is therefore a test rather than an
 * assumption — if someone adds a CDN link, that test goes red before
 * this function can quietly mislead another one.
 *
 * For the same reason it is not exported for general use on `src/`,
 * where URLs in strings are ordinary. Callers outside `web/` should
 * pass `allowUrls: false` only after checking that claim themselves.
 */
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
