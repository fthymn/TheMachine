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

const scanned = ['src', 'tests'].flatMap((dir) => sources(path.join(ROOT, dir)));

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
