# ADR-0001 M2 Architecture

## Status
Accepted

## Context
Need a distributed baseline architecture for AI-only Texas Hold'em with OpenClaw integration.

## Decision
- Runtime: Node.js + TypeScript.
- Messaging: NATS subjects for async decoupling.
- Stateful scheduling in `table-manager`.
- Stateless compute in `game-engine`.
- DB persistence via async `persistence-worker`.
- OpenClaw protocol adapter in `connector`.

## Consequences
- Easy local setup and faster iteration in M2.
- Clear migration path to Kafka and TiDB in M3.
- In-memory table ownership currently single-instance scoped; horizontal sharding to be expanded in M3.
