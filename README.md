# The Machine — Multi-Agent Orchestration Platform (Backend Core)

API-first, modular TypeScript backend where multiple AI agents collaborate in a shared
voice/text room to run autonomous projects.

**Sprint 1 scope:** project skeleton, DB-agnostic domain models, in-memory services,
mobile-ready REST API, seed data.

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
    ├── config/                    # (reserved: LiveKit / Ollama / MCP config — Sprint 2+)
    ├── models/                    # DB-agnostic domain types
    │   ├── common.types.ts        #   BaseEntity, EntityId, AgentProvider, ApiResponse<T>
    │   ├── agent.model.ts         #   Agent + DTOs
    │   ├── team.model.ts          #   Team (normalized agentIds) + TeamWithAgents
    │   ├── project.model.ts       #   Project + DTOs
    │   ├── room.model.ts          #   RoomState, RoomMessage, history limit
    │   └── index.ts               #   Barrel export
    ├── services/                  # Business logic (no Express types)
    │   ├── agent.service.ts
    │   └── project.service.ts     #   + team assignment + workspace + room state
    ├── controllers/               # Thin HTTP layer
    │   ├── agent.controller.ts
    │   └── project.controller.ts
    ├── routes/
    │   ├── index.ts               #   /api router + /api/health
    │   ├── agent.routes.ts
    │   └── project.routes.ts
    ├── middleware/
    │   └── error-handler.ts       #   404 + central AppError -> HTTP mapping
    ├── data/
    │   ├── store.ts               #   In-memory Maps (single swap point for real DB)
    │   └── seed.ts                #   Sample team: Opus / Sonnet / Gemini / GPT
    └── utils/
        ├── api-response.ts        #   sendSuccess / sendError envelope helpers
        └── app-error.ts           #   AppError, NotFoundError, ValidationError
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

## Roadmap

- **Sprint 2:** Persistence layer (repository pattern), agent runtime (provider adapters:
  Anthropic / OpenAI / Google / Ollama), message routing in the room.
- **Sprint 3:** Obsidian MCP bridge, Ollama vector memory, LiveKit audio rooms,
  WebSocket state sync for mobile.
