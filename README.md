# The Machine

API-first, modular TypeScript backend where multiple AI agents collaborate in a shared
voice/text room to run projects autonomously.

Four agents — an Architect, a Lead Developer, a QA Tester and a Product Manager, each on a
different model provider — hold a conversation in a room, use tools to read and write a
project's notes, remember decisions across sessions, and can be joined over live audio.

## Quick Start

```bash
cp .env.example .env     # add provider keys; everything else has defaults
npm install
npm run dev              # http://localhost:3000
npm test                 # 295 cases, no external services required
```

```bash
curl http://localhost:3000/api/health        # open: infrastructure probe
curl -H "Authorization: Bearer $API_TOKEN" http://localhost:3000/api/runtimes
curl -H "Authorization: Bearer $API_TOKEN" http://localhost:3000/api/tools
```

Every route except `/api/health` requires `Authorization: Bearer $API_TOKEN`. Leaving
`API_TOKEN` empty disables auth for local development; `NODE_ENV=production` refuses to start
without it rather than serving an open API.

Requires **Node 22.5+** (for `node:sqlite`). Three runtime dependencies: `express`, `cors`,
`dotenv`.

```bash
docker build -t the-machine .      # runs the suite during the build
docker run -p 3000:3000 -e API_TOKEN=$API_TOKEN the-machine
```

The image runs the test suite as a build step, so the artifact that ships is the one that
passed. It carries no default `API_TOKEN`: the server refuses to start without one, which is
what keeps an unset variable from opening the API.

One known gap: no `package-lock.json` is committed, so the first `npm install` resolves a
fresh tree. The Docker build and CI prefer `npm ci` when a lockfile is present and fall back
rather than failing a clean clone — commit the lockfile from your first install to make
builds reproducible.

## Project Structure

```
the-machine/
├── src/
│   ├── server.ts              # Entrypoint: persistence → seed → tools → listen
│   ├── app.ts                 # Express app factory (importable without binding a port)
│   ├── config/env.ts          # The only reader of process.env, typed
│   ├── models/                # DB-agnostic domain types
│   ├── contract/              # Typed API surface the React Native client imports
│   ├── runtime/               # Provider abstraction
│   │   ├── runtime.types.ts   #   IAgentRuntime + provider-neutral messages & tools
│   │   ├── base.runtime.ts    #   fetch, timeouts, SSE/NDJSON line framing
│   │   ├── runtime.registry.ts
│   │   └── adapters/          #   anthropic · openai · google · ollama
│   ├── services/
│   │   ├── agent.service.ts
│   │   ├── project.service.ts
│   │   └── orchestrator.service.ts   # Routing, turn-taking, the tool loop
│   ├── tools/                 # ITool contract + registry (timeouts, truncation)
│   ├── mcp/                   # Model Context Protocol client (stdio + http)
│   ├── vault/                 # Obsidian vault bridge, path-escape hardened
│   ├── memory/                # Vector memory: embeddings, store, recall
│   ├── livekit/               # Access-token minting (hand-rolled HS256 JWT)
│   ├── speech/                # Voice both ways: ISpeechProvider, ISpeechToTextProvider
│   ├── client/                # Dependency-free typed client for the mobile app
│   ├── events/                # RoomEventBus — orchestrator → transports
│   ├── repositories/          # Persistence seam
│   │   ├── repository.types.ts
│   │   ├── sqlite/            #   Real SQL driver (default)
│   │   └── memory/            #   Map driver + JSON snapshot driver
│   ├── controllers/           # Thin HTTP layer
│   ├── routes/
│   ├── middleware/            # Request logging, body guard, error mapping
│   └── utils/
└── tests/                     # node:test — 109 assertions, no test framework
```

## API

Every response shares one envelope, errors and 404s included:

```json
{ "success": true, "data": { }, "error": null, "meta": { "timestamp": "..." } }
```

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Liveness probe |
| GET | `/api/runtimes` | Which providers are configured |
| GET | `/api/tools` | Tools agents can reach, and which MCP servers backed them |
| GET | `/api/audio/status` | Whether audio is available on this deployment |
| POST | `/api/agents` | Create an agent |
| GET | `/api/agents` · `/api/agents/:id` | List / fetch agents |
| POST | `/api/projects` | Create a project |
| GET | `/api/projects` · `/api/projects/:id` | List / fetch projects |
| POST | `/api/projects/:id/team` | Assign a team (`{ name?, agentIds: [] }`) |
| GET | `/api/projects/:id/workspace` | Project + team + active agents + room, one call |
| GET | `/api/projects/:id/room` | Room state and recent transcript |
| POST | `/api/projects/:id/room/messages` | Speak into the room; returns the agent turns |
| GET | `/api/projects/:id/room/stream` | Server-Sent Events: live deltas, tools, turns |
| PATCH | `/api/projects/:id/room/audio` | Toggle the audio flag |
| POST | `/api/projects/:id/audio/token` | Mint a LiveKit join credential |
| POST | `/api/projects/:id/audio/start` · `/stop` | Start / end the audio session |
| GET | `/api/speech/status` | Which voice providers are usable |
| POST | `/api/speech` | Synthesize arbitrary text (`{ text, voice? }`) |
| GET | `/api/speech/:clip` | Raw audio bytes for a clip, immutably cacheable |
| POST | `/api/projects/:id/room/voice` | Raw audio in, transcript + dispatch out |

`src/contract/api.contract.ts` is the typed version of this table, derived from the domain
models rather than written by hand — a mobile client copies that one file and gets request
and response types for everything.

### Talking to the room

```bash
# directed (default) · round_robin · broadcast
curl -X POST http://localhost:3000/api/projects/<ID>/room/messages \
  -H "Content-Type: application/json" \
  -d '{"content":"@Sonnet draft the auth flow","strategy":"directed"}'

# watch it happen token by token
curl -N http://localhost:3000/api/projects/<ID>/room/stream
```

`directed` answers only @mentioned agents and falls back to round-robin when nobody is
named. `round_robin` gives the floor to the next agent after the last one who held it.
`broadcast` polls every active agent once.

## Configuration

`API_TOKEN` is required — the server will not start without it. Everything else has a
default except provider credentials and `VAULT_BASE_DIR`. `.env.example` documents every
variable the code reads, and a test enforces that, so it cannot fall behind the source.

| Variable | Default | Purpose |
|----------|---------|---------|
| `API_TOKEN` | — | Shared bearer secret. Required in production |
| `STORAGE_DRIVER` | `sqlite` | `sqlite` · `file` (JSON snapshot) · `memory` |
| `MAX_TURNS_PER_DISPATCH` | `4` | Agent replies per message — the token-burn guard |
| `MAX_TOOL_ITERATIONS` | `5` | Tool round-trips per turn before an answer is forced |
| `CONTEXT_WINDOW_MESSAGES` | `20` | Transcript depth fed to each agent |
| `MCP_CONFIG_PATH` | `./mcp.config.json` | MCP servers (see `mcp.config.example.json`) |
| `MEMORY_ENABLED` | `true` | Long-term recall; degrades silently when off |
| `VAULT_BASE_DIR` | — | Required for vault tools; project vault paths are confined to it |
| `LIVEKIT_*` | — | Audio; endpoints report `configured: false` until set |

## Design Decisions

The choices worth knowing about, and why.

**No vendor SDKs — anywhere.** Four model providers, LiveKit, a vector database and a UUID
library were all declined. Each would have brought a dependency tree and its own
breaking-change calendar for what is a JSON POST, an HMAC, a cosine scan or
`crypto.randomUUID`. The result is three runtime dependencies.

**`IAgentRuntime` is the only seam to the model providers.** The domain layer never learns
that a system prompt is a top-level field for one vendor and a message role for another, or
that streamed tool arguments arrive as `partial_json` fragments for Anthropic and
index-keyed fragments for OpenAI. A fifth provider is one new class.

**Repository interfaces are async even in the Map driver.** A synchronous interface would
have forced an async refactor through every service, controller and test the day a real
database arrived. `node:sqlite` is synchronous and its arrival changed nothing above
`repositories/`.

**Three storage drivers, and a parity suite.** An abstraction with one implementation has
never been tested. One body of assertions runs against each driver and fails unless they
behave identically — boolean round-tripping, null vs undefined, caller-specified ordering,
roster order, deterministic transcript ordering, read isolation, cascades.

**Messages are their own table; `RoomMeta` is the row.** Appending to an embedded array is a
read-modify-write of the whole room document per utterance, and a transcript grows without
bound. `RoomState` is the composed read model with a bounded window — the window is a view,
not a limit, so nothing is ever discarded.

**Rotation reads a durable `lastSpeakerId`.** Not `activeSpeakerId`, which is cleared when the
floor is released, and not the transcript: an agent whose provider is down never writes a
message, so a history-derived rotation hands it the floor forever. Recording who was *given*
the floor lets the room route around a failing member.

**A group chat is translated per agent.** `utils/transcript.ts` renders history from each
agent's own point of view — its lines as `assistant`, everyone else speaker-labelled and
merged into `user` turns, because most providers reject two same-role messages in a row.

**Tool activity stays out of the transcript.** A file read is an agent's working-out, not
conversation. In the shared history it would crowd out the actual discussion in every other
agent's context window. Tools surface as events and in each turn's trace instead.

**Four safeguards in the dispatch loop.** A per-room lock (concurrent dispatches would
corrupt transcript ordering), a turn cap, a tool-iteration cap that withholds tools on the
final round so a looping model must answer, and isolated turn failures so one dead provider
degrades to a failed turn rather than a 500.

**MCP, not a direct Obsidian integration.** Obsidian needs a vault bridge either way;
implementing the protocol makes every other MCP server reachable through the same code. One
integration versus a class of them.

**Vault paths are checked with `realpath`.** A symlink inside the vault pointing outside it
passes a string-prefix check. Writes are extension-limited too: a vault is notes, and a `.sh`
dropped into a synced folder is a different risk class.

**Memory is summarized, not raw.** Indexing every utterance fills the vector space with "ok"
and "understood", which carry nothing retrievable and surface on every search. Summarization
also runs *after* the reply is returned — making the operator wait on a note being written
for an answer they already have is latency with nothing to show for it.

**Memory is an enrichment, never a dependency.** Embedding failures, summarizer outages and
recall errors all degrade silently. A room with Ollama switched off loses recall, not
function. Local embeddings also keep a room's entire history off third-party servers.

**SSE, not WebSockets.** Room output is one-directional — clients post over REST and only
read the stream — and SSE survives proxies and reconnects on its own, which matters for a
React Native client on a mobile network. `RoomEventBus` sits between the orchestrator and any
transport, so a WebSocket gateway can be added without touching the conversation engine.

**Agents publish audio but do not subscribe.** Four agents subscribing to each other would be
twelve streams nobody consumes, when they already receive each other's words as text.
Participant identity is derived from the agent id, because LiveKit evicts a participant when
a second joins under the same identity — a stable identity means a reconnect rejoins instead
of kicking the original.

**Speech is synthesized by the server and played by the client.** Publishing audio into a
LiveKit room from a server needs either LiveKit's native server SDK — a different weight
class from the HTTP calls every other integration here makes — or a configured Ingress
endpoint this code cannot assume. So the server synthesizes and serves clips, and the client
plays them in sync with the transcript it already streams. The trade-off is real and worth
stating: a second human joining over LiveKit hears the operator but not the agents, because
agent audio is client-side playback rather than a published track. Server-side publishing
becomes a contained change once an Ingress exists.

**OpenAI is the default voice provider, ElevenLabs the quality option.** A room with a GPT
agent already has `OPENAI_API_KEY`, so speech costs no new account, no new billing
relationship and no new setup step. For a platform whose point is running autonomously, the
step that never has to happen is worth more than a marginally better voice. ElevenLabs is
registered alongside it for when a room is demoed and the voices carry the impression.

**Voices are assigned by roster position.** Four agents arguing in one room are unusable if
they sound alike, and deriving voice from roster index makes the assignment deterministic
across restarts rather than another thing to configure.

**Clips are content-addressed and cached.** Agents repeat themselves — acknowledgements,
restated constraints — and synthesis is billed per character, so an identical line is never
paid for twice. An immutable URL also means clients can cache it for a year.

**A shared secret, not a user model.** This backend has one operator and a mobile client
acting as that operator; inventing accounts and sessions to protect a single-tenant service
would be ceremony, and every route would still check the same thing. Comparison is
timing-safe — a plain `===` returns faster the earlier it finds a mismatched byte, leaking the
secret one character at a time to anyone measuring. Production fails closed: an unset token
is convenient in development and catastrophic in production, so the server refuses to boot.
The SSE route also accepts the token in the query string because `EventSource` cannot set
headers; that is a real weakening — query strings land in proxy logs — so it is confined to
that one route.

**Validation lives in the services, not a schema library.** Domain rules belong where the
domain is, and `ValidationError` already maps to 400. The one gap middleware fills is the
*shape* of the body: `req.body.content` on an array is `undefined`, and the resulting error
names a field rather than the real problem.

## What an independent audit found

Three reviewers — security, reliability, and architecture/correctness — read this codebase
cold, with no knowledge of how it was written. Everything they found is fixed and each fix
carries a regression test. The ones worth knowing about, because they are the kind of bug
that passes review and a green suite:

- **A client-supplied vault root made every path check inside the vault vacuous.** Creating a
  project with `obsidianVaultPath: "/"` turned `vault_read` into arbitrary file read, and
  `/proc/self/environ` holds every API key this server has. Vault roots are now confined to
  `VAULT_BASE_DIR`, validated on the request that sets them.
- **A write followed a symlink at the final path component.** The code realpath'd the parent
  directory and then wrote to the unresolved target. Combined with the above, and with
  `.json` being a writable extension, an agent could rewrite `mcp.config.json` — whose
  entries are handed to `spawn()` — and get arbitrary commands run on the next restart.
- **Auth failed open unless `NODE_ENV` was exactly `"production"`.** Unset, `prod`,
  `Production` and `staging` all served the whole API unauthenticated. The default is now
  inverted: no token means no boot, anywhere, unless `ALLOW_UNAUTHENTICATED=true` is
  deliberately set.
- **A stalled provider bricked a room permanently.** The abort timer was cleared when the
  response *headers* arrived, so stream bodies were read with no deadline at all; a
  half-open socket left the dispatch lock held and that room returned 409 until a restart.
- **A stream cut mid-generation was written into the transcript as a success.** Every adapter
  yielded its result once the line loop ended, without checking that the vendor's terminal
  event ever arrived — so a half-sentence became the agent's durable message, was spoken
  aloud, fed to the next agent as context, and summarized into long-term memory.
- **The tool-iteration cap broke the two vendors it most needed to work on.** Withholding
  tools on the final round left `tool_use` blocks in the history with no `tools` declared,
  which Anthropic and Google reject — turning the loop guard into a failed turn. Tools now
  stay declared and are forbidden with `tool_choice`.
- **A dead MCP child process could take down the whole server.** The transport kept its
  reference after `exit`, so the next write hit a dead pipe and the EPIPE — with no handler —
  became an uncaughtException.
- **MCP children inherited the full parent environment,** so a compromised server could read
  every key without any protocol interaction.
- **One threshold was applied to two incomparable score scales,** which made the advertised
  keyword fallback inert for any realistic sentence while returning empty indistinguishably
  from "nothing is stored".
- **A test was tautological.** The case named "findByIds preserves caller order" called the
  *service*, which re-sorts — so it passed no matter what either driver returned, while the
  README cited it as proof the parity suite covered ordering.

Several claims in this file were also false of the code beneath them, and are now either
implemented or deleted. That category is worth naming: a comment asserting a reason the code
does not implement is harder to catch than a bug, and more expensive to trust.

The patches were then handed to a penetration tester who tried to defeat them with executed
code rather than by reading them. All six held against the threat model they target — an
agent supplying hostile path, id or token strings over the API — and the residual findings
are fixed too, the sharpest being that the vault's confinement boundary was validated once
at construction and never again. That matters more than it first appears: Obsidian vaults
live on synced storage, so a directory changing underneath the process is the normal case,
not an exotic one. Writing the regression test for it then exposed a gap the fix had missed
— `list()` and `search()` used the vault root directly and skipped the boundary check
entirely, which only the adversarial version of the test could surface.

A second reviewer then read the remediation itself, on the grounds that 1,500 lines of fix
code is 1,500 lines nobody has reviewed. It found more than the original audit did in some
respects, and the worst of it was mine:

- **Pinning `senderType` closed half the impersonation hole.** `senderId` still came from the
  request, and the transcript builder keys self-detection on the id — so an agent id, public
  from `GET /api/agents`, was enough to write a line that rendered to that agent as its own
  earlier words and to everyone else under its name, then went into long-term memory the same
  way. The comment above it asserted this was impossible.
- **The atomic-write fix made `append` destroy notes.** Read-modify-write treated any read
  failure as "the file is empty", so one I/O error reduced a note holding every decision
  record to its newest line — in the one tool whose description promises earlier content is
  never lost. It also lost whole entries under concurrency, because the rewrite had traded
  away `O_APPEND`'s atomicity without replacing it.
- **The floor-clearing `finally` re-created the bug the whole remediation targeted.** It
  awaited a storage write before releasing the dispatch lock, so a stalled write bricked a
  room exactly the way a stalled socket used to. Verifying the fix showed it was half a fix:
  the same write was still awaited *inside* the dispatch, so `finally` — and the lock release
  it now performs first — was never reached at all. Presence is now released eventually and
  the lock immediately, which is the right way round.
- **Seven regression tests could not fail.** Each was verified by reverting its fix and
  re-running. Two asserted through a service that rejects the input before the repository
  code under test is reached; one asserted against a mock that never produced the condition;
  one had no assertion at all for a quarter of its cases; one tested a guard rather than the
  ordering in its name; one exercised an empty case its own comment admitted was empty. A
  regression test that cannot fail is worse than no test, because it is cited as proof.

Both reviews are in the git log with the reasoning for each fix.

## Testing

```bash
npm test
```

295 test cases on `node:test`, no test framework and no running services. Notably:

- **Adapters** are verified against a fake provider speaking all four real wire formats,
  including an SSE line split across TCP chunks and tool names arriving in fragments.
- **MCP** is verified against a real stdio JSON-RPC server that answers out of order, so
  id correlation is actually exercised.
- **Repositories** run the parity suite across drivers.
- **LiveKit** tokens are verified by recomputing the HMAC independently of the signer.
- **Vault** tests include a symlink escape attempt and an executable-extension write.
- **The HTTP layer** is tested with request/response doubles — this project's status codes
  and envelope, not Express's router.
- **Auth** covers length-mismatched tokens (which would throw rather than reject without
  digesting first), malformed headers, the query-parameter route confinement, and the
  production boot refusal.
- **Speech** checks both vendors' real request shapes (voice in the body vs the URL path),
  the cache actually preventing a second paid call, path-traversal attempts on clip ids, and
  that a dead voice provider degrades to silence rather than a failed turn.
- **Speech-to-text** asserts the multipart boundary is generated by `fetch` rather than set
  by hand (doing it by hand fails in a way that looks like malformed audio), the
  extension-to-decoder mapping, and that silence is an error rather than an empty message.
- **Request field names** are asserted per vendor — `max_tokens` vs `max_completion_tokens`
  vs `maxOutputTokens` vs `options.num_predict`. Without this, renaming any of them passed
  the entire suite while sending a parameter the provider ignores.
- **The parity suite runs against all three drivers.** Where a guarantee belongs to the
  service rather than the repository — batch-lookup ordering is the only one — the test says
  so and asserts it there, instead of implying the drivers provide it.
- **The boot sequence** is exercised end to end against a real SQLite file — auth check,
  persistence, migrations, seeding, tool registration, restart without re-seeding, floor
  release on shutdown — in the same order `server.ts` performs them. It does not cover the
  Express listener, and does not pretend to; it caught a regression where a fresh install
  with no vault configured could not boot at all.

## Roadmap

Delivered: project skeleton · provider adapters · orchestration · persistence · streaming ·
tool calling · MCP + Obsidian · vector memory · LiveKit tokens · SQLite · API contract ·
test suite · bearer auth · text-to-speech · speech-to-text · typed client · an adversarial
audit and its fixes.

Next: server-side audio publishing once a LiveKit Ingress exists; a Postgres/pgvector driver
when scale calls for it; the React Native UI against `src/client`.
