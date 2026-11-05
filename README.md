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
npm test                 # 120 tests, no external services required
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

Everything has a default except provider credentials. See `.env.example`.

| Variable | Default | Purpose |
|----------|---------|---------|
| `API_TOKEN` | — | Shared bearer secret. Required in production |
| `STORAGE_DRIVER` | `sqlite` | `sqlite` · `file` (JSON snapshot) · `memory` |
| `MAX_TURNS_PER_DISPATCH` | `4` | Agent replies per message — the token-burn guard |
| `MAX_TOOL_ITERATIONS` | `5` | Tool round-trips per turn before an answer is forced |
| `CONTEXT_WINDOW_MESSAGES` | `20` | Transcript depth fed to each agent |
| `MCP_CONFIG_PATH` | `./mcp.config.json` | MCP servers (see `mcp.config.example.json`) |
| `MEMORY_ENABLED` | `true` | Long-term recall; degrades silently when off |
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

## Testing

```bash
npm test
```

120 assertions on `node:test`, no test framework and no running services. Notably:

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

## Roadmap

Delivered: project skeleton · provider adapters · orchestration · persistence · streaming ·
tool calling · MCP + Obsidian · vector memory · LiveKit tokens · SQLite · API contract ·
test suite · bearer auth.

Next: text-to-speech so agents actually speak into the room; a Postgres/pgvector driver when
scale calls for it; a WebSocket gateway alongside SSE; the React Native client against
`src/contract`.
