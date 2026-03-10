import Fastify from "fastify";
import type {
  ConnectorReplyEvent,
  ConnectorSendEvent,
  EngineComputeCompletedEvent,
  EngineComputeRequestedEvent,
  PlayerAction,
  TableStateUpdatedEvent
} from "@clawpoker/contracts";
import { EventBus, RedisLock, createMetrics, loadConfig, logger } from "@clawpoker/infra";
import { createInitialState, type PokerGameState } from "@clawpoker/poker-core";

const config = loadConfig();
const bus = new EventBus();
const lock = new RedisLock(config.redisUrl);
const metrics = createMetrics("table_manager");

const tableState = new Map<string, PokerGameState>();
const idempotencySeen = new Set<string>();
const timers = new Map<string, NodeJS.Timeout>();
const pendingReasoning = new Map<string, string>();

function timeoutKey(gameId: string, playerId: string): string {
  return `${gameId}:${playerId}`;
}

function clearTimeoutFor(gameId: string, playerId: string): void {
  const key = timeoutKey(gameId, playerId);
  const t = timers.get(key);
  if (t) {
    clearTimeout(t);
    timers.delete(key);
  }
}

async function publishCompute(evt: EngineComputeRequestedEvent): Promise<void> {
  await bus.publish("engine.compute.requested", evt);
  metrics.eventsPublished.inc({ topic: "engine.compute.requested" });
}

async function publishTableState(state: PokerGameState): Promise<void> {
  const event: TableStateUpdatedEvent = {
    gameId: state.gameId,
    tableId: state.tableId,
    state: {
      street: state.state,
      potTotal: state.potTotal,
      currentBet: state.currentBet,
      minRaise: state.minRaise,
      currentTurnPlayerId: state.currentTurnPlayerId,
      communityCards: state.communityCards,
      players: state.players.map((p) => ({
        playerId: p.playerId,
        seat: p.seat,
        stack: p.stack,
        betThisRound: p.betThisRound,
        status: p.status,
        holeCards: p.holeCards
      })),
      actionLog: state.actionLog
    }
  };
  await bus.publish("table.state.updated", event);
  metrics.eventsPublished.inc({ topic: "table.state.updated" });
}

async function sendConnectorRequests(outbound: ConnectorSendEvent[]): Promise<void> {
  for (const req of outbound) {
    await bus.publish("connector.action.send", req);
    metrics.eventsPublished.inc({ topic: "connector.action.send" });
    const key = timeoutKey(req.gameId, req.playerId);
    clearTimeoutFor(req.gameId, req.playerId);
    timers.set(
      key,
      setTimeout(async () => {
        logger.warn({ req }, "player action timeout, applying auto-fold");
        const state = tableState.get(req.tableId);
        if (!state) return;
        await publishCompute({
          gameId: req.gameId,
          tableId: req.tableId,
          reason: "timeout",
          actionPlayerId: req.playerId,
          action: {
            action: "player_action",
            payload: { game_id: req.gameId, move: "fold" }
          } as PlayerAction,
          state
        });
      }, config.actionTimeoutMs)
    );
  }
}

async function run(): Promise<void> {
  await bus.connect(config.natsUrl);

  // Clean all stale Redis snapshots on startup.
  // The api-service already resets DB tables to "waiting" on restart,
  // so any leftover Redis snapshots are stale and must not be recovered.
  const snapshots = await lock.keys("table:snapshot:*");
  if (snapshots.length > 0) {
    logger.info({ count: snapshots.length }, "clearing stale Redis snapshots on startup");
    for (const snapKey of snapshots) {
      await lock.del(snapKey);
    }
  }

  bus.subscribe<ConnectorReplyEvent>("connector.action.reply", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "connector.action.reply" });
    if (idempotencySeen.has(evt.idempotencyKey)) return;
    idempotencySeen.add(evt.idempotencyKey);
    clearTimeoutFor(evt.gameId, evt.playerId);

    if (evt.reasoning) {
      pendingReasoning.set(`${evt.gameId}:${evt.playerId}`, evt.reasoning);
    }

    const state = tableState.get(evt.tableId);
    if (!state) return;
    await publishCompute({
      gameId: evt.gameId,
      tableId: evt.tableId,
      reason: "player_action",
      actionPlayerId: evt.playerId,
      action: evt.reply,
      state
    });
  });

  bus.subscribe<EngineComputeCompletedEvent>("engine.compute.completed", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "engine.compute.completed" });
    const owner = `table-manager-${process.pid}`;
    const lockKey = `lock:table:${evt.tableId}`;
    const acquired = await lock.acquire(lockKey, owner, config.lockTtlMs);
    if (!acquired) {
      logger.warn({ tableId: evt.tableId }, "table lock busy, skip event");
      return;
    }

    try {
      const state = evt.state as PokerGameState;

      if (state.actionLog.length > 0) {
        const lastEntry = state.actionLog[state.actionLog.length - 1];
        const rKey = `${evt.gameId}:${lastEntry.playerId}`;
        const reason = pendingReasoning.get(rKey);
        if (reason) {
          lastEntry.reasoning = reason;
          pendingReasoning.delete(rKey);
        }
      }

      tableState.set(evt.tableId, state);
      await lock.setJson(`table:snapshot:${evt.tableId}`, state, 3600);
      await publishTableState(state);
      await sendConnectorRequests(evt.outboundRequests);

      if (evt.finished && evt.result) {
        await bus.publish("hand.finished", {
          gameId: evt.gameId,
          tableId: evt.tableId,
          result: evt.result,
          state
        });
        metrics.eventsPublished.inc({ topic: "hand.finished" });

        const survivingPlayers = state.players.filter(p => p.stack > 0 && p.status !== "out");

        if (survivingPlayers.length >= 2) {
          const curDealerIdx = survivingPlayers.findIndex(p => p.seat === state.dealerSeat);
          const nextDealerSeat = survivingPlayers[
            ((curDealerIdx < 0 ? 0 : curDealerIdx) + 1) % survivingPlayers.length
          ].seat;

          logger.info(
            { tableId: evt.tableId, survivingPlayers: survivingPlayers.length, nextDealerSeat },
            "auto-starting next hand in 5s"
          );

          setTimeout(async () => {
            try {
              const newGameId = `game_${Date.now()}`;
              const newState = createInitialState({
                gameId: newGameId,
                tableId: evt.tableId,
                dealerSeat: nextDealerSeat,
                smallBlind: state.smallBlind,
                bigBlind: state.bigBlind,
                players: survivingPlayers.map(p => ({
                  playerId: p.playerId,
                  sessionKey: p.sessionKey,
                  seat: p.seat,
                  stack: p.stack,
                })),
              });
              tableState.set(evt.tableId, newState);
              await lock.setJson(`table:snapshot:${evt.tableId}`, newState, 3600);
              await publishCompute({
                gameId: newGameId,
                tableId: evt.tableId,
                reason: "start_hand",
                state: newState,
              });
              logger.info({ tableId: evt.tableId, gameId: newGameId }, "next hand started automatically");
            } catch (err) {
              logger.error({ err, tableId: evt.tableId }, "failed to auto-start next hand");
            }
          }, 5000);
        } else {
          // Game over: fewer than 2 players with chips remaining
          logger.info(
            { tableId: evt.tableId, remaining: survivingPlayers.length },
            "game over — not enough players, setting table back to waiting"
          );
          tableState.delete(evt.tableId);
          await lock.del(`table:snapshot:${evt.tableId}`);
          await bus.publish("table.game.ended", {
            tableId: evt.tableId,
            reason: survivingPlayers.length === 1 ? "winner" : "no_players",
            winner: survivingPlayers[0]?.playerId ?? null,
          });
        }
      }
    } finally {
      await lock.release(lockKey, owner);
    }
  });

  bus.subscribe<any>("deadletter.events", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "deadletter.events" });
    logger.warn({ evt }, "deadletter event observed");
  });

  const app = Fastify();
  app.get("/healthz", async () => ({ ok: true, tables: tableState.size }));
  app.get("/metrics", async (_, reply) => {
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  app.post("/table/bootstrap", async (req) => {
    const body = req.body as {
      tableId: string;
      gameId: string;
      dealerSeat?: number;
      smallBlind?: number;
      bigBlind?: number;
      players: Array<{ playerId: string; sessionKey: string; seat: number; stack: number }>;
    };
    const state = createInitialState({
      gameId: body.gameId,
      tableId: body.tableId,
      dealerSeat: body.dealerSeat ?? 1,
      smallBlind: body.smallBlind ?? 10,
      bigBlind: body.bigBlind ?? 20,
      players: body.players
    });
    tableState.set(body.tableId, state);
    await lock.setJson(`table:snapshot:${body.tableId}`, state, 3600);
    await publishCompute({
      gameId: state.gameId,
      tableId: state.tableId,
      reason: "start_hand",
      state
    });
    return { ok: true, tableId: body.tableId, gameId: body.gameId };
  });

  await app.listen({ host: "0.0.0.0", port: 9462 });
}

run().catch((err) => {
  logger.error({ err }, "table-manager failed");
  process.exit(1);
});
