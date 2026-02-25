import { setTimeout as sleep } from "node:timers/promises";

const tableManagerUrl = process.env.TABLE_MANAGER_URL ?? "http://localhost:9462";
const tableCount = Number(process.env.LOADTEST_TABLES ?? 100);
const playersPerTable = Number(process.env.LOADTEST_PLAYERS_PER_TABLE ?? 6);

async function bootstrapTable(i) {
  const body = {
    tableId: `table-${i}`,
    gameId: `game-${i}`,
    dealerSeat: 1,
    smallBlind: 10,
    bigBlind: 20,
    players: Array.from({ length: playersPerTable }).map((_, idx) => ({
      playerId: `agent-${i}-${idx + 1}`,
      sessionKey: `agent:agent-${i}-${idx + 1}:main`,
      seat: idx + 1,
      stack: 1000
    }))
  };
  const res = await fetch(`${tableManagerUrl}/table/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    throw new Error(`bootstrap failed for ${body.tableId}: ${res.status}`);
  }
}

async function main() {
  console.log(`Starting load bootstrap: tables=${tableCount}, players/table=${playersPerTable}`);
  const start = Date.now();
  for (let i = 1; i <= tableCount; i += 1) {
    await bootstrapTable(i);
    if (i % 50 === 0) {
      console.log(`bootstrapped ${i} tables`);
      await sleep(20);
    }
  }
  console.log(`Done in ${Date.now() - start}ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
