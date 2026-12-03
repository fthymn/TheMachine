# The Machine — what it is

A backend that lets several AI agents, from different providers, work together in one shared
room and run a project without a human driving every step.

The human is the operator, not the router. You state what you want, and the agents talk to each
other, use tools, write things down and come back. You can read along, interrupt, or speak into
the room and be heard like anyone else in it.

## The idea in one paragraph

A **project** has a **room**. A **team** of agents is assigned to the project; each agent is a
persona (name, title, backstory) bound to a **runtime** — Anthropic, OpenAI, Google or a local
Ollama model. A message posted into the room is **dispatched** to one or more agents according
to a routing strategy. Each agent sees the room's history rendered from its own point of view,
answers, and may call **tools** while doing so. The replies land back in the room, where the
next dispatch can see them. Long-running knowledge goes into the **vault** (Obsidian notes over
MCP) or into **long-term memory** (a vector index). Everything is reachable over HTTP, and the
room can also be heard and spoken to as audio.

## Why it is built this way

**No vendor SDKs.** Four model providers, LiveKit, the vector store and MCP are all reached
over plain HTTP or stdio behind an interface. Runtime dependencies are exactly `express`,
`cors` and `dotenv`, and a test fails if that set changes. Adding a fifth provider touches one
adapter file; it does not touch the orchestrator, the services, or anything else.

**Database-agnostic by construction.** Services depend on repository interfaces, never on a
driver. Three drivers — SQLite (default), a JSON snapshot, and in-memory — run one body of
assertions, so a behaviour that differs between them is a bug in whichever one diverges, not a
property of that driver. A Postgres/pgvector driver is a new class, not a refactor.

**The API contract is a typed artifact, not documentation.** `src/contract/api.contract.ts`
lists every route; a test compares it against the routes actually registered, in both
directions. The client the mobile app would use imports that contract, so a route change breaks
compilation rather than a user's screen.

**One reader of the environment.** `src/config/env.ts` is the only file that touches
`process.env`, and a test holds `.env.example` to it in both directions — so a new setting is
documented or the suite fails. Every bound in the system is a setting for the same reason: a
ceiling written as a literal next to a configurable one has caused three separate defects here.

**Agent output is untrusted input.** An agent's text, an agent's display name, a tool's name
and a third-party MCP server's descriptions all end up inside another model's prompt. Each of
those is a channel somebody else controls, and each is bounded and structurally separated from
the labels around it. This is the single most productive assumption in the codebase.

## The shape of the code

```
src/
  config/          the only reader of process.env
  contract/        the typed API surface, enforced by tests
  controllers/     HTTP in, HTTP out; no business logic
  services/        projects, agents, orchestration — the actual behaviour
  repositories/    interfaces + sqlite / json / memory drivers
  runtime/         IAgentRuntime and the four provider adapters
  mcp/             JSON-RPC 2.0 client, stdio and HTTP transports
  vault/           path-confined note access for the agents
  memory/          embeddings, vector index, recall
  speech/          text-to-speech and speech-to-text behind interfaces
  events/          the room's event bus, feeding SSE
  client/          a dependency-free typed client for a UI
  middleware/      auth, request context, error mapping
```

The dependency direction is one-way: controllers depend on services, services depend on
repository and runtime interfaces, and nothing in the domain depends on Express, on a database,
or on a provider.

## What it is not

- Not a chat app with a bot in it. The agents talk to each other, and the interesting output is
  the work they produce, not the transcript.
- Not an agent framework to build on. It is one system that does this job.
- Not a UI. There is a typed client ready for one; the app itself is not written.
