# Event Protocol v1 (NATS)

## 1. Purpose

Define topic contracts and delivery rules between backend services.

## 2. Event Envelope

```json
{
  "eventId": "evt_01HQ...",
  "topic": "engine.compute.requested",
  "version": 1,
  "occurredAt": "2026-02-28T12:00:00.000Z",
  "traceId": "trace_...",
  "tableId": "t_001",
  "payload": {}
}
```

Required metadata:

- `eventId` globally unique
- `traceId` propagated from request entrypoint
- `version` per topic schema

## 3. Delivery Rules

- At-least-once delivery; consumers must be idempotent.
- Ordering guarantee only per `tableId` partition semantics.
- Poison messages go to deadletter topic with failure metadata.

## 4. Core Topics

### Existing Core Engine Topics

- `connector.action.send`
- `connector.action.reply`
- `engine.compute.requested`
- `engine.compute.completed`
- `hand.finished`
- `deadletter.events`

### Product Topics to Add (v1)

- `table.created`
- `table.joined`
- `table.left`
- `table.status.changed`
- `hand.started`
- `hand.action.applied`
- `hand.settled`
- `wallet.ledger.appended`
- `agent.status.changed`
- `ranking.updated`
- `audit.logged`

## 5. Payload Rules by Domain

### Table Domain

- `table.created`: blinds, max players, timeout profile, creator metadata
- `table.joined`/`table.left`: userId, agentId, seat, stack delta
- `table.status.changed`: previous status and next status

### Hand Domain

- `hand.started`: handId, dealer seat, participating players
- `hand.action.applied`: player move and resulting state delta
- `hand.settled`: winners, side pots, final chip deltas

### Wallet Domain

- `wallet.ledger.appended`: accountId, direction, amount, reason, refId

### Agent Domain

- `agent.status.changed`: offline/connecting/ready/error, reason code

## 6. Idempotency Requirements

- Producers include deterministic dedupe key when possible.
- Consumers keep bounded dedupe cache keyed by `eventId`.
- Wallet and settlement consumers must use database unique constraints.

## 7. Deadletter Contract

Deadletter payload:

```json
{
  "topic": "hand.settled",
  "eventId": "evt_xxx",
  "failedAt": 1700000000000,
  "error": "constraint violation",
  "retryCount": 3,
  "payload": {}
}
```

## 8. Observability

- Emit counters per topic consumed/published.
- Emit processing latency histogram per consumer + topic.
- All logs include `traceId`, `eventId`, `tableId` when available.
