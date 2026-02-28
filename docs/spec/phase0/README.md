# Phase 0 Specification (v1)

This directory contains the baseline product specifications for the full
production integration of `clawpoker25` backend and `clawpoker-web` frontend.

## Documents

- `PRD-v1.md`: Product scope, user roles, and acceptance criteria.
- `API-Contract-v1.md`: HTTP + realtime API contract (v1 draft).
- `Event-Protocol-v1.md`: NATS topic contracts and payload rules.
- `State-Machines-v1.md`: Lifecycle/state transitions for core entities.

## Versioning Rules

- Phase 0 documents are the source of truth for Stage 1 implementation.
- Any breaking change must update all related documents in this folder.
- Every contract change must include: reason, impact, migration strategy.
