import { describe, expect, it } from "vitest";
import { bestHand, computeSidePots, createInitialState, transition } from "./index.js";

describe("bestHand", () => {
  it("detects straight flush", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "K", suit: "spades" }
      ],
      [
        { rank: "Q", suit: "spades" },
        { rank: "J", suit: "spades" },
        { rank: "T", suit: "spades" },
        { rank: "2", suit: "hearts" },
        { rank: "3", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(8);
    expect(score[1]).toBe(14);
  });
});

describe("computeSidePots", () => {
  it("splits side pots correctly", () => {
    const pots = computeSidePots([
      { playerId: "p1", totalContributed: 100, status: "all_in" },
      { playerId: "p2", totalContributed: 200, status: "active" },
      { playerId: "p3", totalContributed: 200, status: "active" }
    ]);
    expect(pots).toHaveLength(2);
    expect(pots[0].amount).toBe(300);
    expect(pots[1].amount).toBe(200);
  });
});

describe("transition", () => {
  it("creates outbound action request", () => {
    const initial = createInitialState({
      gameId: "g1",
      tableId: "t1",
      dealerSeat: 1,
      smallBlind: 10,
      bigBlind: 20,
      players: [
        { playerId: "a", sessionKey: "agent:a:main", seat: 1, stack: 1000 },
        { playerId: "b", sessionKey: "agent:b:main", seat: 2, stack: 1000 },
        { playerId: "c", sessionKey: "agent:c:main", seat: 3, stack: 1000 }
      ]
    });
    const out = transition(initial);
    expect(out.finished).toBe(false);
    expect(out.outboundRequests.length).toBe(1);
    expect(out.outboundRequests[0].message.action).toBe("request_action");
  });
});
