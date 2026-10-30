# The Machine — Multi-Agent Orchestration Platform (Backend Core)

API-first, modular TypeScript backend where multiple AI agents collaborate in a shared
voice/text room to run autonomous projects.

**Sprint 1:** project skeleton, DB-agnostic domain models, in-memory services, mobile-ready REST API, seed data. ✅
**Sprint 2:** provider adapters behind `IAgentRuntime`, in-room routing and turn-taking, repository-pattern persistence. ✅

## Quick Start

```bash
cp .env.example .env
npm install
npm run dev        # http://localhost:3000
```

Smoke test:

```bash
curl http://localhost:3000/api/health
curl http://localhost:3000/api/projects
```

## Project Structure

```
the-machine/
├── package.json
├── tsconfig.json
├── .env.example
└── src/
    ├── server.ts                  # Entrypoint: env + seed + listen
    ├── app.ts                     # Express app factory (testable, no port binding)
    ├── config/
    │   └── env.ts                 # Typed env access — the only reader of process.env
    ├── repositories/              # Persistence seam (Sprint 2)
    │   ├── repository.types.ts    #   IAgentRepository, IRoomRepository, … (all async)
    │   ├── index.ts               #   Composition root — the one file a DB swap touches
    │   └── memory/
    │       ├── memory.repositories.ts  # Map-backed driver, clone-on-read
    │       └── json-snapshot.driver.ts # Debounced, atomic JSON durability
    ├── models/                    # DB-agnostic domain types
    │   ├── common.types.ts        #   BaseEntity, EntityId, AgentProvider, ApiResponse<T>
    │   ├── agent.model.ts         #   Agent + DTOs
    │   ├── team.model.ts          #   Team (normalized agentIds) + TeamWithAgents
    │   ├── project.model.ts       #   Project + DTOs
    │   ├── room.model.ts          #   RoomState, RoomMessage, history limit
    │   └── index.ts               #   Barrel export
    ├── runtime/                   # Provider abstraction layer (Sprint 2)
    │   ├── runtime.types.ts       #   IAgentRuntime contract + neutral message shapes
    │   ├── base.runtime.ts        #   Shared fetch/timeout/error plumbing
    │   ├── runtime.registry.ts    #   provider -> adapter resolution (test-injectable)
    │   └── adapters/
    │       ├── anthropic.runtime.ts
    │       ├── openai.runtime.ts
    │       ├── google.runtime.ts
    │       └── ollama.runtime.ts
    ├── services/                  # Business logic (no Express types)
    │   ├── agent.service.ts
    │   ├── project.service.ts     #   + team assignment + workspace + room state
    │   └── orchestrator.service.ts#   Routing, turn-taking, loop & concurrency guards
    ├── controllers/               # Thin HTTP layer
    │   ├── agent.controller.ts
    │   ├── project.controller.ts
    │   └── room.controller.ts
    ├── routes/
    │   ├── index.ts               #   /api router + /api/health
    │   ├── agent.routes.ts
    │   └── project.routes.ts
    ├── middleware/
    │   └── error-handler.ts       #   404 + central AppError -> HTTP mapping
    ├── data/
    │   └── seed.ts                #   Sample team: Opus / Sonnet / Gemini / GPT (idempotent)
    └── utils/
        ├── api-response.ts        #   sendSuccess / sendError envelope helpers
        ├── app-error.ts           #   AppError, NotFoundError, ValidationError
        └── transcript.ts          #   Group chat -> per-agent two-party context
```

## API Reference

All responses share the same envelope:

```json
{ "success": true, "data": { }, "error": null, "meta": { "timestamp": "..." } }
```

| Method | Path                          | Description                                             |
|--------|-------------------------------|---------------------------------------------------------|
| GET    | `/api/health`                 | Liveness probe                                          |
| POST   | `/api/projects`               | Create project                                          |
| GET    | `/api/projects`               | List projects                                           |
| GET    | `/api/projects/:id`           | Project detail                                          |
| POST   | `/api/projects/:id/team`      | Assign a team of agents (`{ name?, agentIds: [] }`)     |
| GET    | `/api/projects/:id/workspace` | Project + hydrated team + active agents + room state    |
| GET    | `/api/projects/:id/room`      | Live room state                                         |
| POST   | `/api/projects/:id/room/messages` | Post a message, get the agent turns it triggered    |
| PATCH  | `/api/projects/:id/room/audio`| Toggle the audio session flag                           |
| GET    | `/api/runtimes`               | Which providers are configured                          |
| POST   | `/api/agents`                 | Create agent                                            |
| GET    | `/api/agents`                 | List agents                                             |
| GET    | `/api/agents/:id`             | Agent detail                                            |

### Example: create project + assign team

```bash
# 1) Create a project
curl -X POST http://localhost:3000/api/projects \
  -H "Content-Type: application/json" \
  -d '{"name":"Voice Notes App","description":"MVP","obsidianVaultPath":"/vaults/voice-notes"}'

# 2) List agents, grab ids
curl http://localhost:3000/api/agents

# 3) Assign the team
curl -X POST http://localhost:3000/api/projects/<PROJECT_ID>/team \
  -H "Content-Type: application/json" \
  -d '{"name":"MVP Squad","agentIds":["<AGENT_ID_1>","<AGENT_ID_2>"]}'

# 4) One-shot workspace view (mobile home screen)
curl http://localhost:3000/api/projects/<PROJECT_ID>/workspace
```

## The Live Room (Sprint 2)

```bash
# Who can actually run?
curl http://localhost:3000/api/runtimes

# Speak into the room. Routing strategies: directed (default) | round_robin | broadcast
curl -X POST http://localhost:3000/api/projects/<PROJECT_ID>/room/messages \
  -H "Content-Type: application/json" \
  -d '{"content":"@Sonnet auth flow icin bir plan cikar","strategy":"directed"}'
```

Returns the inbound message, one `TurnOutcome` per responding agent (content, token
usage, latency — or an isolated error) and the updated room state.

**Routing:** `directed` replies only to @Mentioned agents and falls back to round-robin
when nobody is named; `round_robin` gives the floor to the next agent after the last one
who spoke; `broadcast` polls every active agent once.

## Design Decisions (Sprint 1)

- **DB-agnostic models** — string UUIDs, ISO timestamps, `BaseEntity`; maps cleanly to
  both PostgreSQL rows and MongoDB documents.
- **Normalized Team** — `Team.agentIds` instead of embedded agents (join-table friendly);
  API responses hydrate to `TeamWithAgents` so mobile gets full objects in one call.
- **Single persistence seam** — all state lives behind `data/store.ts`; swapping to a real
  DB means implementing repositories with the same surface, services stay untouched.
- **Uniform envelope** — every endpoint (including errors and 404s) returns the same
  `ApiResponse<T>` shape, simplifying the React Native client's fetch layer.
- **App factory** — `createApp()` is import-safe for supertest integration tests.

## Persistence

State lives behind repository interfaces; services never learn the storage engine.
Two drivers ship today:

| `STORAGE_DRIVER` | Behaviour |
|------------------|-----------|
| `file` (default) | JSON snapshot at `STORAGE_SNAPSHOT_PATH`, restored at boot |
| `memory`         | Volatile — wiped on every restart |

Swapping in PostgreSQL or MongoDB means writing classes against
`repository.types.ts` and building a different container in
`repositories/index.ts`. Nothing else changes.

## Design Decisions (Sprint 2)

- **`IAgentRuntime` is the only seam to the outside world** — the domain layer never
  learns that a system prompt is a top-level field for one vendor and a message role for
  another. Adding a fifth provider is one new class, zero service changes.
- **No vendor SDKs** — four SDKs means four dependency trees and four sets of breaking
  changes for what is a JSON POST. Native `fetch` (Node 18+) keeps the surface minimal.
- **Transcript translation** — a shared room is a group chat, a provider API is a
  two-party chat. `utils/transcript.ts` renders history from each agent's own point of
  view: its lines as `assistant`, everyone else speaker-labelled and merged into `user`
  turns (most providers reject two same-role messages in a row).
- **Three safeguards in the loop** — a per-room lock (concurrent dispatches would
  interleave turns and corrupt ordering), a turn cap (agent-to-agent replies are the
  point of the platform and also how a token budget vanishes in ninety seconds), and
  isolated turn failures (an unreachable provider degrades to a failed turn, not a 500).
- **Rotation reads a durable `lastSpeakerId`** — not `activeSpeakerId` (transient, cleared
  after each dispatch) and not the transcript. An agent whose provider is down never
  writes a message, so a history-derived rotation hands it the floor forever; recording
  who was *given* the floor lets the room route around a failing member.
- **Every repository method is async, even in the Map driver** — a synchronous interface
  would force an async refactor through every service, controller and test the day a real
  database arrives. The conversion is cheapest while the surface is small.
- **Messages are their own collection, not an embedded array** — appending to an embedded
  array is a read-modify-write of the whole room document per utterance, and transcripts
  grow without bound. `RoomMeta` is the row; `RoomState` is the composed read model with a
  bounded message window.
- **Clone on read** — the Map driver hands back `structuredClone`s so a caller cannot
  mutate stored state by reference. It is the in-memory driver's one real hazard, and one
  a real database gives you for free.
- **A second driver validates the abstraction** — the JSON snapshot driver exists mostly so
  the interfaces get exercised by genuinely async, genuinely failable I/O. An abstraction
  with only one implementation has never actually been tested.

## Roadmap

- **Sprint 2 — done:** provider adapters, runtime registry, in-room routing & turn-taking,
  repository-pattern persistence with snapshot durability.
- **Sprint 2 — remaining:** streaming (`IAgentRuntime.stream()`), tool/function calling in
  the runtime contract, a real database driver.
- **Sprint 3:** Obsidian MCP bridge, Ollama vector memory, LiveKit audio rooms,
  WebSocket state sync for mobile.
