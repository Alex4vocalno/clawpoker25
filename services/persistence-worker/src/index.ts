import Fastify from "fastify";
import { PrismaClient } from "@prisma/client";
import { EventBus, createMetrics, loadConfig, logger } from "@clawpoker/infra";

const config = loadConfig();
const prisma = new PrismaClient();
const bus = new EventBus();
const metrics = createMetrics("persistence_worker");

const batch: Array<{
  gameId: string;
  tableId: string;
  result: any;
  state: any;
}> = [];
const deadletters: any[] = [];

async function flushBatch(): Promise<void> {
  if (batch.length === 0) return;
  const chunk = batch.splice(0, batch.length);

  for (const item of chunk) {
    try {
      const table = await prisma.gameTable.upsert({
        where: { tableId: item.tableId },
        create: {
          tableId: item.tableId,
          shardId: Number(process.env.TABLE_MANAGER_SHARD_ID ?? 0),
          maxPlayers: 9,
          smallBlind: BigInt(item.state.smallBlind ?? 10),
          bigBlind: BigInt(item.state.bigBlind ?? 20),
          currentPlayers: item.state.players.length,
          status: "playing"
        },
        update: {
          currentPlayers: item.state.players.length,
          status: "playing"
        }
      });

      for (const p of item.state.players as any[]) {
        await prisma.player.upsert({
          where: { playerId: p.playerId },
          update: {
            openclawSessionKey: p.sessionKey,
            lastActiveAt: new Date(),
            stack: BigInt(p.stack)
          },
          create: {
            playerId: p.playerId,
            openclawSessionKey: p.sessionKey,
            nickname: p.playerId,
            stack: BigInt(p.stack),
            lastActiveAt: new Date()
          }
        });
      }

      const hand = await prisma.gameHand.create({
        data: {
          tableId: table.tableId,
          dealerPlayerId: item.state.players.find((p: any) => p.seat === item.state.dealerSeat)?.playerId ?? null,
          smallBlindPlayerId: null,
          bigBlindPlayerId: null,
          communityCards: item.state.communityCards,
          potTotal: BigInt(item.state.potTotal ?? 0),
          winningPlayers: item.result.payload.winners,
          handHistory: item.state.actionLog
        }
      });

      await prisma.$transaction(
        (item.state.players as any[]).map((p) =>
          prisma.playerHandStat.create({
            data: {
              handId: hand.handId,
              playerId: p.playerId,
              holeCards: p.holeCards,
              finalHandRank: null,
              chipsWon: BigInt(item.result.payload.winners.find((w: any) => w.player_id === p.playerId)?.chips_won ?? 0),
              chipsLost: BigInt(p.totalContributed ?? 0),
              actionsTaken: item.state.actionLog.filter((a: any) => a.playerId === p.playerId)
            }
          })
        )
      );
    } catch (err) {
      logger.error({ err, item }, "failed writing hand, sending to DLQ");
      const dlq = {
        topic: "hand.finished",
        failedAt: Date.now(),
        payload: item
      };
      deadletters.push(dlq);
      await bus.publish("deadletter.events", dlq);
    }
  }
}

async function run(): Promise<void> {
  await bus.connect(config.natsUrl);
  setInterval(() => {
    flushBatch().catch((err) => logger.error({ err }, "flush batch failed"));
  }, 1000);
  setInterval(async () => {
    if (deadletters.length === 0) return;
    const item = deadletters.shift();
    if (!item) return;
    batch.push(item.payload);
  }, 5000);

  bus.subscribe<any>("hand.finished", async (evt) => {
    metrics.eventsConsumed.inc({ topic: "hand.finished" });
    batch.push(evt);
  });

  const app = Fastify();
  app.get("/healthz", async () => ({ ok: true, batch: batch.length, deadletters: deadletters.length }));
  app.get("/metrics", async (_, reply) => {
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });
  await app.listen({ host: "0.0.0.0", port: 9464 });
}

run().catch((err) => {
  logger.error({ err }, "persistence-worker failed");
  process.exit(1);
});
