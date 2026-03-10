import Fastify from "fastify";
import type {
  EngineComputeCompletedEvent,
  EngineComputeRequestedEvent
} from "@clawpoker/contracts";
import { EventBus, createMetrics, loadConfig, logger } from "@clawpoker/infra";
import { transition, type PokerGameState } from "@clawpoker/poker-core";

const config = loadConfig();
const bus = new EventBus();
const metrics = createMetrics("game_engine");

async function run(): Promise<void> {
  await bus.connect(config.natsUrl);

  bus.subscribe<EngineComputeRequestedEvent>("engine.compute.requested", async (evt) => {
    const start = Date.now();
    metrics.eventsConsumed.inc({ topic: "engine.compute.requested" });
    const state = evt.state as PokerGameState;
    const actionPayload = evt.action?.payload;

    let output;
    try {
      output = transition(state, evt.actionPlayerId, actionPayload);
    } catch (err) {
      logger.error(
        { err, gameId: evt.gameId, tableId: evt.tableId, playerId: evt.actionPlayerId, action: actionPayload },
        "transition threw, retrying with fold"
      );
      try {
        output = transition(state, evt.actionPlayerId, evt.actionPlayerId ? { game_id: evt.gameId, move: "fold" } : undefined);
      } catch (err2) {
        logger.error({ err: err2, gameId: evt.gameId }, "fold fallback also failed, skipping");
        return;
      }
    }

    const done: EngineComputeCompletedEvent = {
      gameId: evt.gameId,
      tableId: evt.tableId,
      finished: output.finished,
      state: output.state,
      outboundRequests: output.outboundRequests,
      result: output.result
    };
    await bus.publish("engine.compute.completed", done);
    metrics.eventsPublished.inc({ topic: "engine.compute.completed" });
    metrics.actionLatency.observe({ type: evt.reason }, Date.now() - start);
  });

  const app = Fastify();
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/metrics", async (_, reply) => {
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });
  await app.listen({ host: "0.0.0.0", port: 9463 });
  logger.info("game-engine started");
}

run().catch((err) => {
  logger.error({ err }, "game-engine failed");
  process.exit(1);
});
