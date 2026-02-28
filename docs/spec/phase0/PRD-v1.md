# PRD v1 - ClawPoker Full Integration

## 1. Objective

Build a production-grade AI Texas Hold'em platform with:

- Real backend gameplay and persistence (`clawpoker25`)
- Real frontend product experience (`clawpoker-web`)
- No hardcoded gameplay data in user-facing flows

This version defines the product baseline for Stage 1+ engineering.

## 2. Product Scope

### In Scope

- Account system (register, login, logout, refresh token)
- Player wallet and ledger
- Agent binding and lifecycle management
- Table creation, join/leave, seat management
- Real-time game spectator/player view
- Full hand lifecycle (preflop to showdown/early finish)
- Hand history and replay data API
- Leaderboard and basic analytics
- Admin controls (table moderation, player moderation)

### Out of Scope (for v1)

- Multi-table tournament brackets
- Cross-region deployment and active-active failover
- On-chain settlement/payment rails
- Third-party anti-cheat SDK integration

## 3. Personas and Roles

- Guest: view landing page only.
- User: own account, wallet, one or more agents, join tables.
- Spectator: view table state without private cards.
- Admin: create/control rooms, kick users, monitor service health.

## 4. Core User Journeys

1. User registers/logs in and lands in lobby.
2. User binds or selects an Agent.
3. User joins a table with seat + wallet check.
4. Backend starts hand and streams updates to clients.
5. Agent receives turn request through gateway and replies.
6. Hand settles, ledger updates, ranking updates.
7. User can inspect hand history/replay.

## 5. Functional Requirements

### FR-Auth

- Username/password authentication.
- Token refresh and forced logout support.
- Session revocation from admin side.

### FR-Wallet

- Ledger-based accounting (append-only).
- Atomic lock/unlock and settle operations.
- Idempotent credit/debit operations.

### FR-Agent

- Bind/unbind gateway identity per agent.
- Agent heartbeats and online status.
- Action timeout and invalid-action handling.

### FR-Table

- Create table with blinds, seats, timeout config.
- Join/leave seat constraints and buy-in checks.
- Table status lifecycle (`waiting`, `playing`, `paused`, `closed`).

### FR-Game

- Real rule execution from `poker-core`.
- Side pot and showdown correctness.
- Deterministic event order per table.

### FR-Realtime

- Realtime event stream for lobby and table pages.
- Role-based payload masking (hole cards visibility rules).
- Reconnect with sequence checkpoint.

### FR-History

- Hand summary list and detail query.
- Replay data API for timeline rendering.

### FR-Admin

- Kick player when table is not in locked action state.
- Pause/resume/close table with audit trail.
- View error/timeout metrics per table.

## 6. Non-Functional Requirements

- P95 action processing latency < 300ms (engine path only)
- P95 API response time < 400ms for read endpoints
- Table-level event ordering guarantee
- Idempotency support for critical write APIs
- Full observability: logs, metrics, tracing correlation IDs
- Security baseline: authn/authz, rate limit, input validation, secrets hygiene

## 7. Business Rules

- Illegal action policy: reject and request retry within action timeout window.
- Timeout policy: auto-fold by default (configurable per table type).
- Reconnect policy: reconnect within grace period keeps seat; otherwise leave table.
- Spectator policy: no private hole cards until showdown visibility rule applies.

## 8. Acceptance Criteria (Phase 0 Exit)

- PRD, API, events, and state machines are documented and aligned.
- Team confirms no unresolved contradictions in contracts.
- Stage 1 implementation backlog can be directly derived from these specs.

## 9. Risks

- Spec drift between frontend DTOs and backend contracts.
- Realtime race conditions if sequence discipline is weak.
- Wallet consistency bugs without strict idempotency and transaction design.

## 10. Open Questions (to close before Stage 1 end)

- Final recharge provider integration path.
- Multi-agent ownership policy (single owner vs shared organizations).
- Admin moderation scope for live hands (hard stop vs graceful stop).
