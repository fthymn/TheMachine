#!/usr/bin/env python3
"""Break, one at a time, each thing the web guards claim to catch.

Usage: revert-web-guards.py <case>

Every case asserts its pattern matched exactly once AND that the
replacement is present afterwards. A revert that silently does nothing
produces a green run that looks like proof and is worthless; that has
happened in this repository and is the reason for the assertions.
"""
import sys
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent

CASES = {
    # A path typo. The point of the contract guard: this is invisible
    # until an operator clicks the thing in a browser.
    # Qualified with the verb: the bare path appears twice, once to
    # list and once to create, and the script's own match-once
    # assertion caught that before it could write a false green.
    'typo': ('web/api.js', '''request('GET', '/api/projects')''', '''request('GET', '/api/project')'''),
    # A route renamed in the contract while the console still calls the
    # old name — the other direction of the same drift.
    'renamed': ('src/contract/api.contract.ts', "'GET /api/runtimes'", "'GET /api/runtimes2'"),
    # The body parser back above the gate, where it sat for nineteen
    # rounds under a comment claiming otherwise.
    'parser': (
        'src/app.ts',
        '  app.use(requireAuth);\n  app.use(express.json({ limit: env.http.jsonMaxBytes }));',
        '  app.use(express.json({ limit: env.http.jsonMaxBytes }));\n  app.use(requireAuth);',
    ),
    # The UI behind the gate, where nobody can reach the box they would
    # type the token into.
    'static': (
        'src/app.ts',
        '  if (env.http.webDir) {',
        '  app.use(requireAuth);\n  if (env.http.webDir) {',
    ),
    # A webfont from a CDN: the console then needs the internet to
    # render, on a machine whose whole point is that it is local.
    'cdn': (
        'web/styles.css',
        ':root {',
        "@import url('https://fonts.example.com/x.css');\n:root {",
    ),
    # The token in a second query string — the exemption widening from
    # one route to two.
    'token': (
        'web/api.js',
        'const response = await fetch(url, {',
        'const response = await fetch(`${url}?token=${getToken()}`, {',
    ),
    # A hardcoded body limit beside the configured one.
    'limit': (
        'src/app.ts',
        'express.json({ limit: env.http.jsonMaxBytes })',
        "express.json({ limit: '1mb' })",
    ),
}

case = sys.argv[1]
relative, pattern, replacement = CASES[case]
path = ROOT / relative
text = path.read_text(encoding='utf-8')

count = text.count(pattern)
assert count == 1, f'{case}: pattern matched {count} times in {relative}, expected 1'
broken = text.replace(pattern, replacement)
assert replacement in broken, f'{case}: replacement absent after substitution'
assert broken != text, f'{case}: file unchanged'

path.write_text(broken, encoding='utf-8')
print(f'{case}: broke {relative}')
