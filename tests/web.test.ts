import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { stripComments } from './helpers/source';

const ROOT = path.join(__dirname, '..', '..');
const WEB = path.join(ROOT, 'web');

const read = (name: string): string => readFileSync(path.join(WEB, name), 'utf-8');

test('the console ships the three files the server serves', () => {
  // No build step is the point: `npm start` compiles the server and
  // serves these as they are. A bundler would be the first crack in the
  // three-runtime-dependency rule that `imports.test.ts` enforces, and
  // it would mean two things to run instead of one.
  for (const file of ['index.html', 'app.js', 'api.js', 'styles.css']) {
    assert.ok(existsSync(path.join(WEB, file)), `web/${file} is missing`);
  }

  const html = read('index.html');
  assert.match(html, /<script type="module" src="\.\/app\.js">/);
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css"/);
  // Module scripts, so `api.js` is reached through the import graph
  // rather than a second tag.
  assert.doesNotMatch(html, /src="\.\/api\.js"/);
});

test('every API path the console calls is a route in the typed contract', () => {
  // The guard on a deliberate duplication.
  //
  // `web/api.js` restates the handful of endpoints the console uses,
  // because the typed client in `src/client` is emitted as CommonJS for
  // Node and React Native and a browser cannot import it. Shipping a
  // second build just for this page would mean a build step.
  //
  // So the duplication is held by this test rather than by discipline:
  // a typo in a path, or a route renamed in the contract, fails here
  // instead of at runtime in front of an operator.
  const contract = readFileSync(
    path.join(ROOT, 'src', 'contract', 'api.contract.ts'),
    'utf-8',
  );
  const declared = new Set(
    [...contract.matchAll(/'(GET|POST|PATCH|DELETE) (\/api\/[^']*)'/g)].map(
      (m) => `${m[1]} ${m[2]}`,
    ),
  );
  assert.ok(declared.size > 15, `expected the contract's routes, found ${declared.size}`);

  // The console builds paths with template literals, so the ids are
  // replaced by the contract's own `:id` to compare.
  const api = stripComments(read('api.js'));
  const calls = [...api.matchAll(/request\('(GET|POST|PATCH|DELETE)', *`?'?([^`',)]+)/g)].map(
    (m) => `${m[1]} ${m[2].replace(/\$\{[^}]+\}/g, ':id')}`,
  );
  assert.ok(calls.length >= 8, `expected to find the console's calls, found ${calls.length}`);

  const strays = calls.filter((call) => !declared.has(call));
  assert.deepEqual(strays, [], `not routes in the contract: ${strays.join(', ')}`);
});

test('the console never puts the token in a query string except on the stream', () => {
  // `EventSource` cannot set an Authorization header, which is why
  // `src/middleware/auth.ts` accepts `access_token` on exactly one
  // route. A query token lands in proxy logs and browser history, so
  // that exemption is worth keeping to one route — and the obvious
  // second use, `<audio src>`, has the same limitation and a better
  // answer: fetch the bytes with the header and play a blob URL.
  // Comments stripped first. The first version of this counted a
  // mention inside the doc block that EXPLAINS why the token is not in
  // the clip URL, and failed — the same "assertion too broad" trap this
  // repository keeps recording, here in a test about avoiding it.
  const api = stripComments(read('api.js'));
  const uses = [...api.matchAll(/access_token=|[?&]token=/g)].length;
  assert.equal(uses, 1, `the token appears in ${uses} query strings, expected 1`);
  assert.match(api, /room\/stream`?\s*\+?\s*`?\?access_token=/);
  // The clip path fetches with a header instead.
  assert.match(api, /export async function fetchClip[\s\S]*?Authorization: `Bearer/);
});

test('the console asks for no network resource it does not ship', () => {
  // It has to work on a machine with no internet: this is a local
  // operator console for a server running on localhost. A webfont CDN
  // or a script tag pointing at unpkg would make an offline start fail
  // in a way that looks like the server being broken.
  for (const file of ['index.html', 'app.js', 'api.js', 'styles.css']) {
    const source = read(file);
    const remote = [...source.matchAll(/https?:\/\/[^\s'")]+/g)].map((m) => m[0]);
    assert.deepEqual(remote, [], `web/${file} reaches for ${remote.join(', ')}`);
    assert.doesNotMatch(source, /@import\s+url\(/, `web/${file} imports a remote stylesheet`);
  }
});

test('the UI is served before authentication and the body parser after it', () => {
  // Two different answers to one question — what may run before
  // `requireAuth` — and both are deliberate.
  //
  // The page itself must be reachable by someone who has not
  // authenticated: that is where they type the token. It carries no
  // data; every byte it displays comes from `/api`, which stays behind
  // the gate.
  //
  // The body parser must NOT. It used to sit above `requireAuth` under a
  // comment claiming the opposite, which was harmless only while every
  // parser rejection was flattened to 500. Once the error handler
  // learned to forward 413 and 400, an unauthenticated caller could tell
  // a well-formed body (401) from a malformed one (400) from one over
  // the limit (413), and bisect the configured limit.
  const app = readFileSync(path.join(ROOT, 'src', 'app.ts'), 'utf-8');

  const auth = app.indexOf('app.use(requireAuth)');
  const statics = app.indexOf('express.static(');
  const parser = app.indexOf('app.use(express.json(');
  const api = app.indexOf("app.use('/api'");

  assert.ok(auth !== -1 && statics !== -1 && parser !== -1 && api !== -1, 'app.ts changed shape');
  assert.ok(statics < auth, 'the UI must be reachable before the token is known');
  assert.ok(parser > auth, 'no body may be parsed before the request is authenticated');
  assert.ok(api > auth, 'the API must stay behind the gate');

  // And the limit is a setting, not a literal: a bound written twice
  // with one copy hardcoded has caused three separate defects here.
  assert.match(app, /express\.json\(\{ limit: env\./);
});
