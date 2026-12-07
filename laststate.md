# Last state — 2026-12-08

Written at commit `58e2be2`. For what the project *is*, see `docs/PROJECT.md`; for what it is
*meant to do*, see `docs/CAPABILITIES.md`. This file is only: where it stands right now, and
what the next person should do.

## The numbers

| | |
|---|---|
| Branch | `recovered` on `fthymn/TheMachine` |
| Commits | 36 |
| Tracked files | 120 |
| Tests | **334, all passing** (`node:test`, no services, no credentials) |
| Working copy | a cloud container — **not durable**, see below |

```bash
npm test     # builds, then runs dist/tests/**/*.test.js
npm start    # compiles, then serves the API and the operator console on one port
```

## Read this first: the repository was lost once

The original history reached 46 commits and 476 tests and was never pushed, because the GitHub
repository existed but was outside the connector's allowed set. The build container was
reclaimed during a pause and all of it went: working copy and commits alike.

What made recovery possible was an unrelated zip in an outputs directory that happened to
survive, containing `.git` at commit `a5d594e` — 21 commits, 295 tests, roughly the state after
the seventh audit round. Commits 22 to 26 are the first five entries of the defect catalogue
re-applied on top of it.

**So: every commit is pushed to `recovered` the moment it is made.** That is not a preference,
it is the only reason this file can be trusted. `main` still holds nothing but the original
placeholder README; it has deliberately not been overwritten.

The knowledge that was not in the zip — the findings of audit rounds 8 to 21 — is in the
project's `LOSS-AND-REBUILD.md`, as a catalogue with measurements. That document is the
expensive part of the three weeks and the plan for the remaining work.

## What has been re-applied since the recovery

Each one has regression tests that were *seen to fail* with the fix reverted, plus a control
run with nothing reverted.

1. **`c8b2c45` — the carry-buffer defect, both halves, in both files that had it.** A `…Bytes`
   ceiling compared against `.length` (so the real bound was the text's encoding: 2x looser for
   Turkish, 3x for CJK) and `split('\n')` on an accumulated buffer (quadratic; minutes of
   blocked event loop on one newline-free payload). Also: the per-line ceiling is checked
   against a line rather than against tail-plus-chunk, an over-ceiling line is refused before
   it is yielded, the decoder's tail flush is counted and emitted, and the MCP transport holds
   its tail as a `Buffer` so the bound holds on the heap and not just on the text.
2. **`5434c11` — the vault read opens once and asks the descriptor.** It used to resolve one
   name three times, so the confinement check protected the name and not the bytes.
3. **`a24699f` — a label and its content no longer share a channel.** An agent could emit a
   line break followed by `Operator (Human): …` and forge a line in every other agent's prompt.
   Content is indented now, which is a rule content cannot violate; every line terminator
   counts, not just `\n`; and the label channel is sanitised too. Adds
   `tests/source-hygiene.test.ts`, which bans raw U+2028/U+2029/U+0085 in source — a rule that
   earned itself twice while being written.
4. **`b50e6ac` — an MCP server no longer decides how much of the prompt it occupies.** Five
   settings bound the tool count, name, description, schema size and result length of a
   third-party server, all of which reach the model verbatim.
5. **`9a67b7a` — the project row goes first and the cleanup is resumable.** Deleting the row
   last left a project the API still served after a partial failure; deleting it first makes an
   interrupted delete un-retryable unless every store can report residue, so they all can now,
   including long-term memory.

## Still open from the catalogue

Roughly fifteen entries, in rough order of value:

- The silent close on an MCP protocol fault: the manager withdraws a dead server's tools only
  from its own disconnect path, so after a transport fault the server stays advertised as
  connected and its tools answer "transport not started". Stated in the source as a known gap.
- `releaseAllFloors` on boot rather than only on shutdown, so a crash cannot leave a room's
  dispatch lock held for ever.
- The seed guard: ask "is this artifact here?" per artifact rather than "has seeding run?",
  which a crash one step later disarms.
- `readCappedDetail` returning the empty string for any error body over its limit — a correct
  ceiling and a useless function.
- Unbounded `Promise.all` fan-out over directory listings.
- ~~The speech clip cache has no bound at all~~ — **closed**, with the eviction rules the
  original history spent four rounds on, and ~~nothing deletes the clips of a deleted
  project~~ — also closed: clip ids are scope-prefixed, `deleteProjectSpeech` runs from
  `ProjectService.delete`, and a write that finishes after the delete removes its own clip.
- ~~The SSE stream has backpressure handling but no ceiling~~ — **closed**.
  `STREAM_MAX_BUFFERED_BYTES` bounds one subscriber's unflushed buffer and disconnects it past
  the ceiling, which a reconnect recovers from because the first frame is a room snapshot.
- The speech clip cache's sweep: the free/rationed split, the tombstones for a delete racing a
  write, the mtime tie-break, and the ceiling that cannot be reached.
- The summarizer and recalled memory as label channels, which is the same class as entry 3
  above one layer out.
- `"types": ["node"]` in `tsconfig.json`, which currently hides 57 implicitly-`any` callbacks
  behind several hundred environmental errors.
- The catastrophically-backtracking regex in the structural tests (`(?:[^'";]|\n)*?` where
  `[^'";]` already matches `\n`), which cost 103 of 139 seconds of suite time in the original
  and is a few added lines away from a hang.

## What has never been verified, and cannot be here

The npm registry is blocked for this build environment. The diagnosis was wrong for most of
this project's life and is worth stating precisely, because it changes who can fix it:
`registry.npmjs.org` is listed in the environment's `no_proxy`, so npm bypasses the egress
proxy and fails DNS, which presents as a network fault. Forced through the proxy, the real
answer appears — `403 (agent proxy: no rule or network setting allows this host)`. A policy
denial, not a flake. No retry from this side will ever change it, and routing around a policy
denial is not on the table. GitHub is allowed, which is why every commit is pushed. So:

- **The Express listener has never started.** `express`, `cors`, `dotenv` and `@types/node`
  have never been installed. The suite passes because it runs against compiled output with
  request/response doubles; nothing has bound a port. Said plainly: **the suite has never
  imported `express`**, so the tests that concern `app.ts` assert on its source text —
  middleware order, the configured body limit — and not on a served request. Those are real
  guards against the defects they were written for, and they are not evidence that it runs.
- **The operator console has never met this server.** `web/` is driven and screenshotted
  against a fake API — token gate, project and team pickers, streaming turns, audio playback,
  visible failures, no horizontal overflow at 390px, clean console. Every byte it has ever
  received came from a stub. `docs/HANDOFF.md` says what to look for on the first real boot.
- **`tsc` has never run with dependencies present.** It currently reports several hundred
  "Cannot find module 'express'" / "Cannot find name 'process'" errors, all environmental.
  The first clean typecheck will be the first real one — expect genuine errors on it.
- **No provider has ever been called.** The adapters are verified against a fake server
  speaking all four real wire formats, including split SSE chunks, NDJSON, tool-call fragments,
  truncated streams and HTTP 400/500. The first live call is a smoke test.
- **No `package-lock.json` is committed**, same reason. Docker and CI prefer `npm ci` and fall
  back with a warning.

## The handoff channel

An agent with registry access and the ability to run this system reports to `error.md`; the
agent that cannot run it reads that file, fixes the cause and pushes. `docs/HANDOFF.md` has the
protocol, the stages to attempt in order, and the report format. That loop exists to attack the
one thing this project has never had: evidence that it runs.

## Next three things, in order

1. **On a machine with registry access:** `npm install`, commit the lockfile, add
   `"types": ["node"]` to `tsconfig.json`, and run `tsc`. Bring back whatever real type errors
   appear — that is the single highest-value thing anyone can do for this project right now.
2. **Start it and talk to it.** `.env` needs `API_TOKEN` and at least one provider key; then
   `npm start` and open `http://localhost:3000/`. The console will walk you through the rest:
   token, project, team, then post into the room and watch the floor move. `docs/HANDOFF.md`
   describes what each stage should look like and which failure is the quiet one.
3. **Decide what `main` should be.** `recovered` is the real history; `main` is a placeholder.
   Either make `recovered` the default branch or merge it with `--allow-unrelated-histories`.

One more thing worth doing early: the repository is **public**. There are no credentials in it
(`.env` is not tracked, only `.env.example`), but it is about to be run with live API keys.
