# clawpoker25 (M2)

Distributed Texas Hold'em AI battle backend (Node.js + TypeScript).

## Quick Start

1. Copy `.env.example` to `.env`.
2. Start infra:
   - `docker compose up -d`
3. Install deps:
   - `pnpm install`
4. Generate Prisma client:
   - `pnpm prisma:generate`
5. Run services:
   - `pnpm dev`

## Services

- `@clawpoker/connector`: OpenClaw WebSocket adapter.
- `@clawpoker/table-manager`: Stateful scheduler and timeout controller.
- `@clawpoker/game-engine`: Stateless engine worker.
- `@clawpoker/persistence-worker`: Async DB writer and replay worker.

## Packages

- `@clawpoker/contracts`: JSON schemas and event types.
- `@clawpoker/poker-core`: Game logic (FSM, hand evaluator, side pots).
- `@clawpoker/infra`: Shared infra utilities (NATS, logging, metrics, Redis lock).
