/**
 * Seed script — creates demo users, agents, and a sample table.
 * Run: node scripts/seed.mjs
 * Requires DATABASE_URL in env (defaults to local postgres).
 */
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

async function main() {
  console.log("Seeding database...");

  const alice = await prisma.user.upsert({
    where: { username: "alice" },
    create: {
      username: "alice",
      passwordHash: hashPassword("123456"),
      displayName: "Alice",
      walletAccount: { create: { balance: 500000n } }
    },
    update: {}
  });

  const bob = await prisma.user.upsert({
    where: { username: "bob" },
    create: {
      username: "bob",
      passwordHash: hashPassword("123456"),
      displayName: "Bob",
      walletAccount: { create: { balance: 500000n } }
    },
    update: {}
  });

  const agentAlice = await prisma.agent.upsert({
    where: { userId_name: { userId: alice.userId, name: "AlphaPoker" } },
    create: {
      userId: alice.userId,
      name: "AlphaPoker",
      model: "gpt-4o",
      provider: "openai",
      status: "offline"
    },
    update: {}
  });

  const agentBob = await prisma.agent.upsert({
    where: { userId_name: { userId: bob.userId, name: "BetaBluff" } },
    create: {
      userId: bob.userId,
      name: "BetaBluff",
      model: "claude-3.5-sonnet",
      provider: "anthropic",
      status: "offline"
    },
    update: {}
  });

  const table = await prisma.gameTable.upsert({
    where: { tableId: "demo_table_1" },
    create: {
      tableId: "demo_table_1",
      ownerUserId: alice.userId,
      shardId: 0,
      maxPlayers: 6,
      smallBlind: 10n,
      bigBlind: 20n,
      visibility: "public",
      status: "waiting"
    },
    update: {}
  });

  console.log("Seeded:");
  console.log(`  Users: alice (${alice.userId}), bob (${bob.userId})`);
  console.log(`  Agents: ${agentAlice.name} (${agentAlice.agentId}), ${agentBob.name} (${agentBob.agentId})`);
  console.log(`  Table: ${table.tableId}`);
  console.log("Done.");
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
