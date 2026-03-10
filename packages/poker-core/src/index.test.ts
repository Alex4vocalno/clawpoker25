import { describe, expect, it } from "vitest";
import { applyAction, bestHand, computeSidePots, createInitialState, transition } from "./index.js";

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

  it("detects four of a kind", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "A", suit: "hearts" }
      ],
      [
        { rank: "A", suit: "diamonds" },
        { rank: "A", suit: "clubs" },
        { rank: "K", suit: "spades" },
        { rank: "2", suit: "hearts" },
        { rank: "3", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(7);
  });

  it("detects full house", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "A", suit: "hearts" }
      ],
      [
        { rank: "A", suit: "diamonds" },
        { rank: "K", suit: "clubs" },
        { rank: "K", suit: "spades" },
        { rank: "2", suit: "hearts" },
        { rank: "3", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(6);
  });

  it("detects flush", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "9", suit: "spades" }
      ],
      [
        { rank: "7", suit: "spades" },
        { rank: "5", suit: "spades" },
        { rank: "3", suit: "spades" },
        { rank: "2", suit: "hearts" },
        { rank: "K", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(5);
  });

  it("detects straight", () => {
    const score = bestHand(
      [
        { rank: "6", suit: "spades" },
        { rank: "5", suit: "hearts" }
      ],
      [
        { rank: "4", suit: "diamonds" },
        { rank: "3", suit: "clubs" },
        { rank: "2", suit: "spades" },
        { rank: "K", suit: "hearts" },
        { rank: "Q", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(4);
  });

  it("detects three of a kind", () => {
    const score = bestHand(
      [
        { rank: "7", suit: "spades" },
        { rank: "7", suit: "hearts" }
      ],
      [
        { rank: "7", suit: "diamonds" },
        { rank: "K", suit: "clubs" },
        { rank: "2", suit: "spades" },
        { rank: "3", suit: "hearts" },
        { rank: "9", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(3);
  });

  it("detects two pair", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "K", suit: "hearts" }
      ],
      [
        { rank: "A", suit: "diamonds" },
        { rank: "K", suit: "clubs" },
        { rank: "2", suit: "spades" },
        { rank: "3", suit: "hearts" },
        { rank: "9", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(2);
  });

  it("detects one pair", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "K", suit: "hearts" }
      ],
      [
        { rank: "A", suit: "diamonds" },
        { rank: "Q", suit: "clubs" },
        { rank: "2", suit: "spades" },
        { rank: "3", suit: "hearts" },
        { rank: "9", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(1);
  });

  it("detects high card", () => {
    const score = bestHand(
      [
        { rank: "A", suit: "spades" },
        { rank: "K", suit: "hearts" }
      ],
      [
        { rank: "9", suit: "diamonds" },
        { rank: "7", suit: "clubs" },
        { rank: "5", suit: "spades" },
        { rank: "3", suit: "hearts" },
        { rank: "2", suit: "clubs" }
      ]
    );
    expect(score[0]).toBe(0);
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

  it("handles single pot when all contribute equally", () => {
    const pots = computeSidePots([
      { playerId: "p1", totalContributed: 100, status: "active" },
      { playerId: "p2", totalContributed: 100, status: "active" }
    ]);
    expect(pots).toHaveLength(1);
    expect(pots[0].amount).toBe(200);
  });

  it("handles multiple all-ins at different levels", () => {
    const pots = computeSidePots([
      { playerId: "p1", totalContributed: 50, status: "all_in" },
      { playerId: "p2", totalContributed: 150, status: "all_in" },
      { playerId: "p3", totalContributed: 300, status: "active" }
    ]);
    expect(pots).toHaveLength(3);
    expect(pots[0].amount).toBe(150);
    expect(pots[1].amount).toBe(200);
    expect(pots[2].amount).toBe(150);
  });
});

describe("createInitialState", () => {
  it("creates state with correct blinds posted", () => {
    const state = createInitialState({
      gameId: "g1",
      tableId: "t1",
      dealerSeat: 1,
      smallBlind: 10,
      bigBlind: 20,
      players: [
        { playerId: "a", sessionKey: "s:a", seat: 1, stack: 1000 },
        { playerId: "b", sessionKey: "s:b", seat: 2, stack: 1000 },
        { playerId: "c", sessionKey: "s:c", seat: 3, stack: 1000 }
      ]
    });
    expect(state.state).toBe("preflop");
    expect(state.smallBlind).toBe(10);
    expect(state.bigBlind).toBe(20);
    expect(state.potTotal).toBeGreaterThan(0);
    expect(state.players).toHaveLength(3);
    expect(state.communityCards).toHaveLength(0);
    expect(state.deck.length).toBe(52 - 6);
  });

  it("handles heads-up (2 players) correctly", () => {
    const state = createInitialState({
      gameId: "g2",
      tableId: "t2",
      dealerSeat: 1,
      smallBlind: 5,
      bigBlind: 10,
      players: [
        { playerId: "a", sessionKey: "s:a", seat: 1, stack: 500 },
        { playerId: "b", sessionKey: "s:b", seat: 2, stack: 500 }
      ]
    });
    expect(state.players).toHaveLength(2);
    expect(state.state).toBe("preflop");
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

describe("applyAction", () => {
  function makeState() {
    return createInitialState({
      gameId: "g1",
      tableId: "t1",
      dealerSeat: 1,
      smallBlind: 10,
      bigBlind: 20,
      players: [
        { playerId: "a", sessionKey: "s:a", seat: 1, stack: 1000 },
        { playerId: "b", sessionKey: "s:b", seat: 2, stack: 1000 },
        { playerId: "c", sessionKey: "s:c", seat: 3, stack: 1000 }
      ]
    });
  }

  it("applies fold action correctly", () => {
    const state = makeState();
    const out = transition(state);
    const actingPlayer = out.state.currentTurnPlayerId;
    if (!actingPlayer) return;
    const next = applyAction(out.state, actingPlayer, { game_id: "g1", move: "fold" });
    const player = next.players.find((p) => p.playerId === actingPlayer);
    expect(player?.status).toBe("folded");
    expect(next.actionLog.length).toBeGreaterThan(0);
  });

  it("applies call action correctly", () => {
    const state = makeState();
    const out = transition(state);
    const actingPlayer = out.state.currentTurnPlayerId;
    if (!actingPlayer) return;
    const next = applyAction(out.state, actingPlayer, { game_id: "g1", move: "call" });
    const player = next.players.find((p) => p.playerId === actingPlayer);
    expect(player?.status).toBe("active");
  });

  it("records round info in action log", () => {
    const state = makeState();
    const out = transition(state);
    const actingPlayer = out.state.currentTurnPlayerId;
    if (!actingPlayer) return;
    const next = applyAction(out.state, actingPlayer, { game_id: "g1", move: "call" });
    const lastAction = next.actionLog[next.actionLog.length - 1];
    expect(lastAction.round).toBe("preflop");
    expect(lastAction.playerId).toBe(actingPlayer);
  });

  it("applies raise action correctly", () => {
    const state = makeState();
    const out = transition(state);
    const actingPlayer = out.state.currentTurnPlayerId;
    if (!actingPlayer) return;
    const raiseAmount = out.state.currentBet * 2;
    const next = applyAction(out.state, actingPlayer, { game_id: "g1", move: "raise", amount: raiseAmount });
    expect(next.currentBet).toBe(raiseAmount);
  });
});
