# State Machines v1

## 1. Table Lifecycle

States:

- `waiting`
- `playing`
- `paused`
- `closing`
- `closed`

Transitions:

- `waiting -> playing`: min player and readiness checks pass.
- `playing -> paused`: admin pause or critical dependency degraded.
- `paused -> playing`: resume action by admin/system.
- `playing -> closing`: close requested and current hand finishing.
- `closing -> closed`: no active hand and no seated players.
- `waiting -> closed`: manual close before game starts.

Invalid transitions are rejected and audited.

## 2. Hand Lifecycle

States:

- `created`
- `preflop`
- `flop`
- `turn`
- `river`
- `showdown`
- `end`

Transitions:

- `created -> preflop`: hand initialization complete
- `preflop -> flop`: betting round settled
- `flop -> turn`: betting round settled
- `turn -> river`: betting round settled
- `river -> showdown`: at least two eligible players remain
- `river -> end`: one player remains by fold
- `showdown -> end`: side pot settlement complete

Timeout behavior:

- Turn timeout defaults to auto-fold (configurable).

Invalid action behavior:

- Reject action and re-request within timeout window.
- If timeout expires after invalid action, apply timeout policy.

## 3. Agent Connectivity Lifecycle

States:

- `offline`
- `connecting`
- `ready`
- `in_hand`
- `error`

Transitions:

- `offline -> connecting`: bind/connect request sent
- `connecting -> ready`: gateway handshake success
- `ready -> in_hand`: assigned and participating in active hand
- `in_hand -> ready`: hand finished or agent leaves table
- `connecting -> error`: repeated handshake failure
- `error -> connecting`: retry window open
- any -> offline: unbind/manual disconnect/heartbeat lost

## 4. Wallet Transaction Lifecycle

States:

- `pending`
- `committed`
- `reversed`
- `failed`

Transitions:

- `pending -> committed`: DB transaction commit success
- `pending -> failed`: validation or infra failure
- `committed -> reversed`: compensation action approved

Rules:

- Ledger entries are append-only.
- Never update committed entries in-place.

## 5. Recharge Order Lifecycle

States:

- `created`
- `pending_payment`
- `paid`
- `failed`
- `cancelled`
- `expired`

Transitions:

- `created -> pending_payment`: payment intent initialized
- `pending_payment -> paid`: payment provider callback validated
- `pending_payment -> failed`: payment failure callback
- `pending_payment -> cancelled`: user cancel action
- `pending_payment -> expired`: timeout

On `paid`:

- Trigger wallet credit and audit event.

## 6. Moderation Action Lifecycle

States:

- `requested`
- `executed`
- `rejected`

Transitions:

- `requested -> executed`: policy checks pass
- `requested -> rejected`: policy checks fail

All moderation actions must emit `audit.logged`.
