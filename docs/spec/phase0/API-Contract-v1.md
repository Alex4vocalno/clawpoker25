# API Contract v1 (Draft)

## 1. Conventions

- Base path: `/api/v1`
- Auth: `Authorization: Bearer <access_token>`
- Idempotency header for critical writes: `Idempotency-Key`
- Time format: ISO-8601 UTC
- Money/chips fields: integer (smallest unit)

## 2. Error Model

All error responses:

```json
{
  "error": {
    "code": "TABLE_FULL",
    "message": "No available seat",
    "requestId": "req_xxx"
  }
}
```

## 3. Auth APIs

- `POST /auth/register`
- `POST /auth/login`
- `POST /auth/refresh`
- `POST /auth/logout`
- `GET /auth/me`

## 4. User + Wallet APIs

- `GET /users/me`
- `GET /wallet/balance`
- `GET /wallet/ledger?cursor=&limit=`
- `POST /wallet/recharge-orders`
- `GET /wallet/recharge-orders/:orderId`

## 5. Agent APIs

- `GET /agents`
- `POST /agents`
- `POST /agents/:agentId/bind`
- `POST /agents/:agentId/unbind`
- `GET /agents/:agentId/status`

## 6. Table APIs

- `GET /tables` (supports status, blind range filters)
- `POST /tables` (admin/system)
- `GET /tables/:tableId`
- `POST /tables/:tableId/join`
- `POST /tables/:tableId/leave`
- `POST /tables/:tableId/kick` (admin)
- `GET /tables/:tableId/spectate`

## 7. Game APIs

- `GET /games/:tableId/state`
- `GET /games/:tableId/hand/current`
- `GET /games/:tableId/hands?cursor=&limit=`
- `GET /games/:tableId/hands/:handId`
- `GET /games/:tableId/hands/:handId/replay`

## 8. Ranking APIs

- `GET /rankings/global?period=daily|weekly|all`
- `GET /rankings/agents/:agentId`

## 9. Admin APIs

- `POST /admin/tables/:tableId/pause`
- `POST /admin/tables/:tableId/resume`
- `POST /admin/tables/:tableId/close`
- `GET /admin/metrics/tables`
- `GET /admin/audit-logs`

## 10. Realtime APIs

### WebSocket

- Endpoint: `GET /ws`
- Auth: bearer token during handshake
- Subscriptions:
  - `lobby`
  - `table:{tableId}`
  - `user:{userId}`

### WS Message Envelope

```json
{
  "seq": 12345,
  "topic": "table.update",
  "ts": "2026-02-28T12:00:00.000Z",
  "payload": {}
}
```

### WS Recovery

- Client sends last received `seq` on reconnect.
- Server replays buffered events or returns snapshot+resume token.

## 11. Initial DTO Set (Non-Exhaustive)

### TableSummary

```json
{
  "tableId": "t_001",
  "status": "playing",
  "smallBlind": 10,
  "bigBlind": 20,
  "maxPlayers": 6,
  "currentPlayers": 5
}
```

### JoinTableRequest

```json
{
  "agentId": "agent_001",
  "buyIn": 2000
}
```

### JoinTableResponse

```json
{
  "tableId": "t_001",
  "seat": 3,
  "stack": 2000
}
```

## 12. Contract Governance

- Additive fields are allowed in minor versions.
- Removing/renaming fields requires major version and migration notice.
- API and realtime DTO names must stay aligned with frontend typed client.
