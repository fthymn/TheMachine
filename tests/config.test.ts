import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Documentation that can silently drift is the same class of problem as
 * a comment asserting a reason the code does not implement: both are
 * confident and wrong, and both cost more to trust than to check.
 *
 * So this is enforced rather than reviewed. It caught 21 undocumented
 * variables the first time it ran — including VAULT_BASE_DIR, which by
 * then was required for vault tools to work at all and appeared nowhere
 * an operator would look.
 */

const ROOT = path.resolve(__dirname, '..', '..');

function readRepoFile(relative: string): string {
  // Compiled output lives in dist/, so the repo root is two levels up.
  return readFileSync(path.join(ROOT, relative), 'utf-8');
}

/** Every env key the config module reads. */
function declaredInCode(): Set<string> {
  const source = readRepoFile('src/config/env.ts');
  const keys = new Set<string>();
  for (const match of source.matchAll(/\b(?:str|int)\(\s*'([A-Z0-9_]+)'/g)) {
    keys.add(match[1]);
  }
  // Read directly rather than through a helper.
  for (const match of source.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
    keys.add(match[1]);
  }
  return keys;
}

/** Every key .env.example mentions, commented out or not. */
function documented(): Set<string> {
  const keys = new Set<string>();
  for (const line of readRepoFile('.env.example').split('\n')) {
    const match = /^\s*#?\s*([A-Z0-9_]+)=/.exec(line);
    if (match) keys.add(match[1]);
  }
  return keys;
}

test('every configuration variable the code reads is documented', () => {
  const missing = [...declaredInCode()].filter((key) => !documented().has(key)).sort();
  assert.deepEqual(
    missing,
    [],
    `undocumented in .env.example: ${missing.join(', ')}`,
  );
});

test('.env.example documents nothing the code does not read', () => {
  const code = declaredInCode();
  const stale = [...documented()].filter((key) => !code.has(key)).sort();
  // A variable an operator sets that nothing reads is worse than an
  // undocumented one: it looks like it works.
  assert.deepEqual(stale, [], `documented but unread: ${stale.join(', ')}`);
});

test('the required variables are marked as required', () => {
  const example = readRepoFile('.env.example');
  // API_TOKEN stops the server booting and VAULT_BASE_DIR disables a
  // whole capability; an operator should not have to read the source to
  // find that out.
  assert.match(example, /Auth \(REQUIRED\)/);
  assert.match(example, /REQUIRED for vault tools/);
});

test('no real credential is committed in the example file', () => {
  const example = readRepoFile('.env.example');
  for (const line of example.split('\n')) {
    const match = /^\s*(ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_API_KEY|ELEVENLABS_API_KEY|LIVEKIT_API_SECRET|API_TOKEN)=(.+)$/.exec(
      line,
    );
    assert.equal(match, null, `a value is set for a secret: ${line}`);
  }
});
