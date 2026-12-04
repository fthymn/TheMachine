# The Machine — the capabilities it is meant to have

What the product is supposed to do, independent of how much of it is built. Each item says
plainly where it stands: **built**, **partly built**, or **not built**. "Built" here means the
code exists and is covered by tests against fakes — see `laststate.md` for the fact that
nothing has yet run against a live provider.

## 1. A room where agents collaborate

| | |
|---|---|
| Several agents, from different providers, in one shared conversation | **built** |
| Each agent sees the room from its own point of view (its own lines as its own, everyone else's labelled) | **built** |
| Routing: direct a message at one agent, go round the team, or broadcast to all | **built** |
| The operator can speak into the room and be treated as a participant | **built** |
| Agents address each other by name and take turns without a human choosing who speaks | **built** |
| An agent can decline, disagree, or hand work back | **built** (a property of the prompt, not of code) |
| Agents keep working while nobody is watching | **not built** — every dispatch is request-driven; there is no scheduler |

## 2. Tools the agents can actually use

| | |
|---|---|
| Tool calling, with a loop so a tool result can inform the next step | **built** |
| Read, write, append, list and search notes in an Obsidian vault | **built** |
| Notes are confined to the vault — an agent cannot reach the rest of the disk | **built** |
| Any third-party MCP server can be attached and its tools offered to the agents | **built** (stdio and HTTP transports) |
| A hostile or broken MCP server cannot flood or hijack the prompt | **built** (five bounds, all settings) |
| Agents can run code, or touch anything outside the vault and MCP | **not built**, and deliberately so |

## 3. Memory

| | |
|---|---|
| Short-term: the room's recent history, per dispatch | **built** |
| Long-term: embeddings + vector search over what was said, recalled into later prompts | **built** (local Ollama embeddings, in-process cosine search, keyword fallback) |
| A summarizer that condenses a long room into durable notes | **built** |
| Memory is per project and dies with the project | **built** |
| Memory survives a restart | **built** (SQLite-backed) |
| Memory that spans projects, or an organisation-wide index | **not built** |

## 4. Voice

| | |
|---|---|
| Agent turns can be synthesized to audio | **built** (provider behind an interface, content-addressed clip cache, bounded by `SPEECH_CACHE_MAX_BYTES`) |
| The operator can send a recording and have it transcribed and dispatched in one request | **built** |
| The agent roster is used as recognition vocabulary, so names transcribe correctly | **built** |
| A real-time audio room where the operator hears agents and talks over them | **partly built** — LiveKit access tokens are real and verified; nothing publishes audio into the room yet |
| Server-side audio publishing | **not built** — needs a LiveKit Ingress |

## 5. The surface a client talks to

| | |
|---|---|
| A complete REST API, typed in an enforced contract | **built** (21 routes) |
| Live streaming of the room to a client | **built** (SSE) — but see the correction below |
| A dependency-free typed client for a mobile or web app | **built** |
| Bearer-token auth, timing-safe, failing closed | **built** |
| The React Native app | **not built** |
| Multi-user accounts, roles, sharing | **not built** — there is one operator token |

## 6. Operability

| | |
|---|---|
| Runs against SQLite with no external services | **built** |
| Swappable storage: SQLite, JSON snapshot, in-memory, one parity suite | **built** |
| Every limit is a documented setting, not a literal | **built** |
| Graceful shutdown, flushing pending writes | **built** |
| Deleting a project removes its room, its team, its memory — and finishes the job if interrupted | **built** |
| A stalled provider cannot hold a room's dispatch lock for ever | **built** |
| Health and status endpoints reporting which providers and MCP servers are usable | **built** |
| Docker and CI | **partly built** — both exist, neither has run green with dependencies installed |
| More than one replica | **not built**, and not designed: the dispatch lock, the clip cache sweep and the seed guard are all single-process reasoning |

## 7. The quality bar

This is a capability too, and it is the one the project has spent most of its time on.

| | |
|---|---|
| Every fix carries a regression test that has been *seen to fail* with the fix reverted | **built** — it is the repository's central rule |
| Mutation scripts live in files, assert their own match, and run under a control block | **built** |
| Independent adversarial audit rounds, each attacking the previous round's fixes | **built** — 21 rounds in the original history, all summarised |
| Comments are held to the same standard as code; a false comment is a defect | **built** |
| A live smoke test against real providers | **not built** — needs keys and a machine that can install dependencies |

## Two corrections to this document

Written down rather than quietly edited, because an overstated capability
document is worse than none: it is the thing that stops someone looking.

**1. The SSE stream has backpressure handling, not a bound.** This file
claimed "a bound on what may buffer". What `stream.controller.ts` actually
does is check the return value of `res.write`, and while the socket is
stalled it DROPS `turn.delta` events — which is a sound strategy for a
token stream, and it keeps one `drain` listener rather than one per event.
But there is no ceiling on `res.writableLength`, and every non-delta event
(turn.start, turn.end, message.created) is written regardless of how far
behind the client is. A slow reader on a busy room can still accumulate
without limit. In the original history this was measured at 52.6MB
buffered on one subscriber.

**2. The speech clip cache had no size bound at all.** ~~Every
synthesized clip is written to `SPEECH_CACHE_DIR` and nothing ever removes
one.~~ **Closed.** `SPEECH_CACHE_MAX_BYTES` and the eviction sweep are in
the tree now, with the four rounds' worth of rules the original history
paid for: only what the sweep controls counts against the budget, the
exemption is keyed on the name just written rather than on recency,
abandoned temps are reclaimed in their own loop rather than rationed, ties
in mtime break by name, and a clip larger than the whole ceiling is
accepted and reported rather than chased.

The first is still open and is in `laststate.md`.

## What "done" would mean

1. `npm install` and `tsc` run clean on a machine with registry access, with a committed
   lockfile.
2. The listener starts and one real dispatch per provider succeeds.
3. The remaining entries in the recovered defect catalogue are closed.
4. A LiveKit Ingress makes the audio room real rather than token-only.
5. A UI exists on top of `src/client`.

Items 1 and 2 are the only ones that cannot be done in the build environment this project has
been developed in, and they gate everything that would tell us the system actually works.
