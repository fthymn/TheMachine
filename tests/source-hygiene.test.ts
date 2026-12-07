import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..', '..');

/**
 * The banned characters, built from their code points.
 *
 * Deliberately not written as literals, and not as escapes either. This
 * file is scanned by its own test, and the first two attempts at writing
 * it were broken by the very thing they ban: the escapes were rendered as
 * the raw characters, the file stopped parsing, and "Unexpected end of
 * input" was the only clue. Built from code points, there is nothing to
 * get wrong and nothing for an editor to normalise.
 *
 * They are: LINE SEPARATOR, PARAGRAPH SEPARATOR and NEXT LINE.
 */
const BANNED: Array<[string, string]> = [
  ['U+2028 LINE SEPARATOR', String.fromCharCode(0x2028)],
  ['U+2029 PARAGRAPH SEPARATOR', String.fromCharCode(0x2029)],
  ['U+0085 NEXT LINE', String.fromCharCode(0x85)],
];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (full.endsWith('.ts') || full.endsWith('.js')) out.push(full);
  }
  return out;
}

// `web` too: the console's files are source, and a raw separator in a
// regex literal there breaks the page at load with no server-side sign
// of it at all.
const scanned = ['src', 'tests', 'web'].flatMap((dir) => sources(path.join(ROOT, dir)));

test('no source file contains a raw line separator', () => {
  // These three are LineTerminators to the ECMAScript grammar, which
  // makes them a special hazard in source rather than a style question.
  // Inside a regular expression literal the literal ENDS at one, so the
  // file fails to parse with "Invalid regular expression: missing /".
  // Inside a string they are legal and therefore worse: invisible in
  // every editor and every diff, and the module they break is the one
  // that stops loading.
  //
  // In the original history one pasted character took 34 tests out of a
  // run with no indication that they had not been executed. Written as a
  // two-character escape, each produces the identical character at
  // runtime, so the raw form is never needed.
  const offenders: string[] = [];

  for (const file of scanned) {
    const text = readFileSync(file, 'utf-8');
    for (const [name, char] of BANNED) {
      const at = text.indexOf(char);
      if (at !== -1) {
        const line = text.slice(0, at).split('\n').length;
        offenders.push(`${path.relative(ROOT, file)}:${line} contains a raw ${name}`);
      }
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `write these from String.fromCharCode or as escapes:\n  ${offenders.join('\n  ')}`,
  );
});

test('the separator ban is checked against files that actually exist', () => {
  // An assertion over an empty set passes, so a wrong ROOT or a changed
  // layout would make the test above vacuous rather than red — the exact
  // failure mode it exists to prevent.
  assert.ok(scanned.length > 50, `expected to scan the tree, found ${scanned.length} files`);
  assert.ok(
    scanned.some((f) => f.endsWith(path.join('utils', 'transcript.ts'))),
    'transcript.ts must be among the scanned files',
  );
  // And the detector itself works: it must find a planted character.
  for (const [name, char] of BANNED) {
    assert.notEqual(`a${char}b`.indexOf(char), -1, `the detector cannot see ${name}`);
  }
});

test('every store the project delete touches has a probe in its resume branch', () => {
  // The silent failure this prevents.
  //
  // `ProjectService.delete` removes the project row first, so an
  // interrupted delete is only finishable if each store it touched can
  // report residue. Round 21 of the original history found the memory
  // store had no probe while the rule requiring one was already written
  // down — added in the same edit that applied it to the other store.
  // Nothing fails when a store is missed: the new store simply never
  // gets cleaned up on a retry, and no test and no log mentions it.
  //
  // Structural on purpose, and narrow on purpose: it checks that every
  // `deleteX`-shaped call in the delete body has a matching residue
  // probe named in the same function. It cannot know whether a probe is
  // CORRECT — the behavioural tests in bootstrap.test.ts do that — only
  // that one exists.
  const source = readFileSync(path.join(ROOT, 'src', 'services', 'project.service.ts'), 'utf-8');
  const body = source.slice(source.indexOf('async delete('), source.indexOf('async assignTeam('));
  assert.ok(body.length > 200, 'the delete body was not located');

  // What the delete removes, and the probe that must answer for it.
  const stores: Array<[string, string]> = [
    ['repos().teams.delete', 'teams.findByProjectId'],
    ['repos().rooms.deleteRoom', 'rooms.findMeta'],
    ['deleteProjectMemory', 'projectMemoryResidue'],
    ['deleteProjectSpeech', 'projectSpeechResidue'],
  ];

  for (const [removal, probe] of stores) {
    assert.ok(body.includes(removal), `the delete no longer calls ${removal}`);
    assert.ok(
      body.includes(probe),
      `${removal} has no residue probe in the resume branch (expected ${probe})`,
    );
  }

  // And the backstop that catches a store added without being listed
  // here: anything that looks like a per-project removal must appear in
  // the table above, so adding one to the delete fails this test until
  // its probe is named.
  const removals = [...body.matchAll(/\b(deleteProject[A-Za-z]+|delete(?:Room)?)\(/g)].map(
    (m) => m[1],
  );
  const known = new Set(['delete', 'deleteRoom', 'deleteProjectMemory', 'deleteProjectSpeech']);
  const unknown = [...new Set(removals)].filter((name) => !known.has(name));
  assert.deepEqual(
    unknown,
    [],
    `a new per-project removal needs a residue probe and an entry above: ${unknown.join(', ')}`,
  );
});

test('the floors are released on boot, unconditionally', () => {
  // Structural, and it has to be: `express` is not installed in this
  // build environment, so no test in this suite can start the listener.
  // What that leaves is pinning the statement — and the previous
  // generation of this check shows how narrow a pin can be.
  //
  // It compared three `indexOf` positions, which detects REORDERING and
  // not removal: wrapping the call in `if (process.env.X === 'true')`, or
  // moving it into a function nothing calls, left all three tokens
  // present and in the required order with the floors unreleased. Then
  // the version that pinned the line's exact text was defeated by
  // `const releaseAllFloors = async () => undefined;` inserted above it,
  // which leaves the pinned line exactly where the test requires and
  // makes it a no-op.
  //
  // So three assertions: the statement verbatim, no local binding may
  // shadow the name, and the name must be the imported one. What this
  // still cannot catch, stated rather than left implied: a mutation that
  // renames the import and calls the renamed binding. That needs a
  // parser.
  const source = readFileSync(path.join(ROOT, 'src', 'server.ts'), 'utf-8');

  assert.match(
    source,
    /^ {2}await releaseAllFloors\(\);$/m,
    'server.ts must call releaseAllFloors as an unconditional top-level statement',
  );
  assert.doesNotMatch(
    source,
    /\b(?:const|let|var|function)\s+releaseAllFloors\b/,
    'nothing in server.ts may shadow the releaseAllFloors import',
  );
  assert.match(
    source,
    /import\s*\{[^}]*\breleaseAllFloors\b[^}]*\}\s*from/,
    'releaseAllFloors must be the imported binding',
  );

  // And it runs on BOOT, before the listener: a release that only
  // happens on shutdown covers exactly the exits that do not leave a
  // floor held.
  const release = source.search(/^ {2}await releaseAllFloors\(\);$/m);
  const persistence = source.indexOf('await initPersistence()');
  const listen = source.indexOf('app.listen(');
  assert.ok(persistence !== -1 && listen !== -1, 'server.ts must boot persistence and listen');
  assert.ok(
    release > persistence,
    'the floors can only be released once persistence is initialised',
  );
  assert.ok(release < listen, 'the floors must be released before the listener accepts requests');

  // The claim here is the ORDER, not an exact line.
  //
  // Moving the call to just above `app.listen` keeps this test green, and
  // it should: nothing can take a floor before the listener accepts a
  // request, so anywhere between `initPersistence` and `app.listen` is
  // equally correct. That mutation is recorded as behaviour-preserving
  // rather than counted as a verified revert — contriving an assertion to
  // redden it would pin this file's current layout instead of its
  // behaviour, which is how a structural test turns into a tax on
  // refactoring.
});
