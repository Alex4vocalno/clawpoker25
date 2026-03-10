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

      const rakeAmount = BigInt(item.result.payload.rake ?? 0);
      const hand = await prisma.gameHand.create({
        data: {
          tableId: table.tableId,
          dealerPlayerId: item.state.players.find((p: any) => p.seat === item.state.dealerSeat)?.playerId ?? null,
          smallBlindPlayerId: null,
          bigBlindPlayerId: null,
          communityCards: item.state.communityCards,
          potTotal: BigInt(item.state.potTotal ?? 0),
          rake: rakeAmount,
          winningPlayers: item.result.payload.winners,
          handHistory: item.state.actionLog,
          status: "end"
        }
      });

      const winners = item.result.payload.winners as Array<{ player_id: string; chips_won: number }>;
      const winnerMap = new Map(winners.map((w) => [w.player_id, w.chips_won]));

      const seatedPlayers = await prisma.tableSeat.findMany({
        where: { tableId: item.tableId, status: "seated" },
        select: { userId: true, playerId: true }
      });
      const playerToUser = new Map(seatedPlayers.filter(s => s.playerId).map(s => [s.playerId!, s.userId]));

      await prisma.$transaction(async (tx) => {
        for (const p of item.state.players as any[]) {
          const chipsWon = winnerMap.get(p.playerId) ?? 0;
          const chipsLost = Number(p.totalContributed ?? 0);
          await tx.playerHandStat.create({
            data: {
              handId: hand.handId,
              playerId: p.playerId,
              holeCards: p.holeCards,
              finalHandRank: null,
              chipsWon: BigInt(chipsWon),
              chipsLost: BigInt(chipsLost),
              actionsTaken: item.state.actionLog.filter((a: any) => a.playerId === p.playerId)
            }
          });

          const delta = chipsWon - chipsLost;
          await tx.handSettlement.create({
            data: {
              handId: hand.handId,
              playerId: p.playerId,
              result: delta > 0 ? "win" : delta < 0 ? "loss" : "split",
              chipsDelta: BigInt(delta)
            }
          });

          await tx.tableSeat.updateMany({
            where: {
              tableId: item.tableId,
              playerId: p.playerId,
              status: "seated"
            },
            data: {
              stackInPlay: BigInt(p.stack ?? 0)
            }
          });

          const userId = playerToUser.get(p.playerId);
          if (userId && delta !== 0) {
            const wallet = await tx.walletAccount.findUnique({ where: { userId } });
            if (wallet) {
              const idempKey = `hand-${hand.handId}-player-${p.playerId}`;
              const existing = await tx.walletLedger.findUnique({ where: { idempotencyKey: idempKey } });
              if (!existing) {
                if (delta > 0) {
                  await tx.walletAccount.update({
                    where: { accountId: wallet.accountId },
                    data: {
                      lockedBalance: { increment: BigInt(delta) }
                    }
                  });
                  await tx.walletLedger.create({
                    data: {
                      accountId: wallet.accountId,
                      direction: "credit",
                      amount: BigInt(delta),
                      availableDelta: BigInt(0),
                      lockedDelta: BigInt(delta),
                      reason: "settle_win",
                      referenceType: "hand",
                      referenceId: String(hand.handId),
                      idempotencyKey: idempKey,
                      metadata: { tableId: item.tableId, chipsWon, chipsLost }
                    }
                  });
                } else {
                  const loss = BigInt(Math.abs(delta));
                  await tx.walletAccount.update({
                    where: { accountId: wallet.accountId },
                    data: {
                      lockedBalance: { decrement: loss }
                    }
                  });
                  await tx.walletLedger.create({
                    data: {
                      accountId: wallet.accountId,
                      direction: "debit",
                      amount: loss,
                      availableDelta: BigInt(0),
                      lockedDelta: BigInt(-Number(loss)),
                      reason: "settle_loss",
                      referenceType: "hand",
                      referenceId: String(hand.handId),
                      idempotencyKey: idempKey,
                      metadata: { tableId: item.tableId, chipsWon, chipsLost }
                    }
                  });
                }
              }
            }
          }
        }

        if (rakeAmount > 0n) {
          const rakeIdempKey = `rake-hand-${hand.handId}`;
          const existingRake = await tx.walletLedger.findUnique({ where: { idempotencyKey: rakeIdempKey } });
          if (!existingRake) {
            let houseWallet = await tx.walletAccount.findUnique({ where: { userId: "SYSTEM_HOUSE" } });
            if (!houseWallet) {
              const houseUser = await tx.user.upsert({
                where: { userId: "SYSTEM_HOUSE" },
                create: { userId: "SYSTEM_HOUSE", username: "house", passwordHash: "N/A" },
                update: {}
              });
              houseWallet = await tx.walletAccount.create({
                data: { userId: houseUser.userId, balance: BigInt(0), lockedBalance: BigInt(0) }
              });
            }
            await tx.walletAccount.update({
              where: { accountId: houseWallet.accountId },
              data: { balance: { increment: rakeAmount } }
            });
            await tx.walletLedger.create({
              data: {
                accountId: houseWallet.accountId,
                direction: "credit",
                amount: rakeAmount,
                availableDelta: rakeAmount,
                lockedDelta: BigInt(0),
                reason: "rake",
                referenceType: "hand",
                referenceId: String(hand.handId),
                idempotencyKey: rakeIdempKey,
                metadata: { tableId: item.tableId, potTotal: Number(item.state.potTotal ?? 0) }
              }
            });
          }
        }

        const actionRows = (item.state.actionLog as Array<any>).map((action, idx) => ({
          handId: hand.handId,
          tableId: item.tableId,
          playerId: action.playerId,
          seq: idx + 1,
          street: (action.round ?? "preflop") as "preflop" | "flop" | "turn" | "river" | "showdown",
          actionType: action.move,
          amount: action.amount ? BigInt(action.amount) : null,
          payload: action
        }));
        if (actionRows.length > 0) {
          await tx.handAction.createMany({
            data: actionRows
          });
        }
      });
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
