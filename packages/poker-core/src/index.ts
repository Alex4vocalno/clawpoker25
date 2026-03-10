import type { Card, ConnectorSendEvent, GameResult, PlayerAction } from "@clawpoker/contracts";

export type PlayerStatus = "active" | "folded" | "all_in" | "out";
export type GameState = "created" | "preflop" | "flop" | "turn" | "river" | "showdown" | "end";

export interface PlayerState {
  playerId: string;
  sessionKey: string;
  seat: number;
  stack: number;
  betThisRound: number;
  totalContributed: number;
  status: PlayerStatus;
  holeCards: Card[];
}

export interface PokerGameState {
  gameId: string;
  tableId: string;
  state: GameState;
  dealerSeat: number;
  smallBlind: number;
  bigBlind: number;
  potTotal: number;
  currentBet: number;
  minRaise: number;
  currentTurnPlayerId?: string;
  players: PlayerState[];
  deck: Card[];
  communityCards: Card[];
  actedPlayerIds: string[];
  actionLog: Array<{
    playerId: string;
    move: string;
    amount?: number;
    round?: "preflop" | "flop" | "turn" | "river";
    ts: number;
    reasoning?: string;
  }>;
}

const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"] as const;
const SUITS = ["spades", "hearts", "diamonds", "clubs"] as const;
const RANK_MAP: Record<string, number> = Object.fromEntries(RANKS.map((r, i) => [r, i + 2]));

export function createDeck(): Card[] {
  const cards: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      cards.push({ rank, suit });
    }
  }
  return cards;
}

export function shuffle<T>(arr: T[]): T[] {
  const clone = [...arr];
  for (let i = clone.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [clone[i], clone[j]] = [clone[j], clone[i]];
  }
  return clone;
}

export function nextState(state: GameState): GameState {
  const transitions: Record<GameState, GameState> = {
    created: "preflop",
    preflop: "flop",
    flop: "turn",
    turn: "river",
    river: "showdown",
    showdown: "end",
    end: "end"
  };
  return transitions[state];
}

function activePlayers(state: PokerGameState): PlayerState[] {
  return state.players.filter((p) => p.status === "active" || p.status === "all_in");
}

function isRoundDone(state: PokerGameState): boolean {
  const active = state.players.filter((p) => p.status === "active");
  if (active.length <= 1) {
    return true;
  }
  const unsettled = active.some((p) => p.betThisRound !== state.currentBet && p.stack > 0);
  const allActed = active.every((p) => state.actedPlayerIds.includes(p.playerId));
  return !unsettled && allActed;
}

function draw(state: PokerGameState, n: number): Card[] {
  const cards = state.deck.splice(0, n);
  if (cards.length !== n) {
    throw new Error("Deck exhausted");
  }
  return cards;
}

function playerById(state: PokerGameState, playerId: string): PlayerState {
  const player = state.players.find((p) => p.playerId === playerId);
  if (!player) throw new Error(`Player not found: ${playerId}`);
  return player;
}

export function getLegalActions(state: PokerGameState, playerId: string): Array<"fold" | "check" | "call" | "raise" | "all_in"> {
  const p = playerById(state, playerId);
  if (p.status !== "active") return [];
  const diff = Math.max(state.currentBet - p.betThisRound, 0);
  const actions: Array<"fold" | "check" | "call" | "raise" | "all_in"> = ["fold"];
  if (diff === 0) actions.push("check");
  if (diff > 0 && p.stack >= diff) actions.push("call");
  if (p.stack > diff) actions.push("raise");
  if (p.stack > 0) actions.push("all_in");
  return actions;
}

export function applyAction(state: PokerGameState, playerId: string, action: PlayerAction["payload"]): PokerGameState {
  const next = structuredClone(state);
  const p = playerById(next, playerId);
  if (p.status !== "active") return next;
  const diff = Math.max(next.currentBet - p.betThisRound, 0);
  const legal = getLegalActions(next, playerId);

  let actualMove = action.move;
  let actualAmount = action.amount;

  if (!legal.includes(actualMove as any)) {
    if (actualMove === "check" && legal.includes("call")) {
      actualMove = "call";
    } else if (actualMove === "call" && legal.includes("check")) {
      actualMove = "check";
    } else {
      actualMove = "fold";
    }
  }

  if (actualMove === "fold") {
    p.status = "folded";
  } else if (actualMove === "check") {
    // diff === 0 guaranteed by getLegalActions
  } else if (actualMove === "call") {
    const paid = Math.min(diff, p.stack);
    p.stack -= paid;
    p.betThisRound += paid;
    p.totalContributed += paid;
    next.potTotal += paid;
    if (p.stack === 0) p.status = "all_in";
  } else if (actualMove === "raise") {
    let target = actualAmount ?? (next.currentBet + next.minRaise);
    if (target <= next.currentBet) target = next.currentBet + next.minRaise;
    const toPay = target - p.betThisRound;
    if (toPay > p.stack) {
      actualMove = "all_in";
      const allInPay = p.stack;
      p.stack = 0;
      p.betThisRound += allInPay;
      p.totalContributed += allInPay;
      next.potTotal += allInPay;
      if (p.betThisRound > next.currentBet) {
        next.minRaise = Math.max(next.minRaise, p.betThisRound - next.currentBet);
        next.currentBet = p.betThisRound;
        next.actedPlayerIds = [playerId];
      }
      p.status = "all_in";
    } else {
      p.stack -= toPay;
      p.betThisRound = target;
      p.totalContributed += toPay;
      next.potTotal += toPay;
      next.minRaise = Math.max(next.minRaise, target - next.currentBet);
      next.currentBet = target;
      if (p.stack === 0) p.status = "all_in";
      next.actedPlayerIds = [playerId];
    }
  } else if (actualMove === "all_in") {
    const toPay = p.stack;
    p.stack = 0;
    p.betThisRound += toPay;
    p.totalContributed += toPay;
    next.potTotal += toPay;
    if (p.betThisRound > next.currentBet) {
      next.minRaise = Math.max(next.minRaise, p.betThisRound - next.currentBet);
      next.currentBet = p.betThisRound;
      next.actedPlayerIds = [playerId];
    }
    p.status = "all_in";
  }

  next.actedPlayerIds = Array.from(new Set([...next.actedPlayerIds, playerId]));
  next.actionLog.push({
    playerId,
    move: actualMove,
    amount: actualAmount,
    round: ["preflop", "flop", "turn", "river"].includes(next.state) ? (next.state as "preflop" | "flop" | "turn" | "river") : undefined,
    ts: Date.now()
  });
  return next;
}

function resetRoundBets(state: PokerGameState): void {
  state.currentBet = 0;
  state.minRaise = state.bigBlind;
  state.actedPlayerIds = [];
  for (const p of state.players) p.betThisRound = 0;
}

function firstActiveAfterSeat(state: PokerGameState, seat: number): PlayerState | undefined {
  const ordered = [...state.players].sort((a, b) => a.seat - b.seat);
  const idx = ordered.findIndex((p) => p.seat === seat);
  for (let i = 1; i <= ordered.length; i += 1) {
    const p = ordered[(idx + i) % ordered.length];
    if (p.status === "active") return p;
  }
  return undefined;
}

function nextActor(state: PokerGameState): PlayerState | undefined {
  const current = state.currentTurnPlayerId
    ? state.players.find((p) => p.playerId === state.currentTurnPlayerId)
    : undefined;
  const baseSeat = current?.seat ?? state.dealerSeat;
  return firstActiveAfterSeat(state, baseSeat);
}

function requestForPlayer(state: PokerGameState, p: PlayerState): ConnectorSendEvent {
  const round = state.state as "preflop" | "flop" | "turn" | "river";
  return {
    gameId: state.gameId,
    tableId: state.tableId,
    playerId: p.playerId,
    sessionKey: p.sessionKey,
    idempotencyKey: `${state.gameId}-${round}-${p.playerId}-${Date.now()}`,
    message: {
      action: "request_action",
      payload: {
        game_id: state.gameId,
        table_id: state.tableId,
        round,
        pot_total: state.potTotal,
        current_bet: state.currentBet,
        min_raise: state.minRaise,
        legal_actions: getLegalActions(state, p.playerId),
        your_hand: p.holeCards,
        community_cards: state.communityCards,
        players: state.players.map((pl) => ({
          player_id: pl.playerId,
          seat: pl.seat,
          stack: pl.stack,
          bet_this_round: pl.betThisRound,
          status: pl.status
        })),
        timeout_seconds: 30
      }
    }
  };
}

export interface SidePot {
  potId: string;
  amount: number;
  eligiblePlayerIds: string[];
}

export function computeSidePots(players: Array<Pick<PlayerState, "playerId" | "totalContributed" | "status">>): SidePot[] {
  const contenders = players.filter((p) => p.totalContributed > 0 && p.status !== "folded");
  if (contenders.length === 0) return [];
  const levels = [...new Set(contenders.map((p) => p.totalContributed))].sort((a, b) => a - b);
  let previous = 0;
  const pots: SidePot[] = [];

  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i];
    const eligible = contenders.filter((p) => p.totalContributed >= level).map((p) => p.playerId);
    const contributors = players.filter((p) => p.totalContributed >= level).length;
    const amount = (level - previous) * contributors;
    if (amount > 0) {
      pots.push({ potId: `pot-${i + 1}`, amount, eligiblePlayerIds: eligible });
    }
    previous = level;
  }

  return pots;
}

type Score = [number, ...number[]];

function evalFive(cards: Card[]): Score {
  const ranks = cards.map((c) => RANK_MAP[c.rank]).sort((a, b) => b - a);
  const suits = cards.map((c) => c.suit);
  const freq = new Map<number, number>();
  for (const r of ranks) freq.set(r, (freq.get(r) ?? 0) + 1);
  const entries = [...freq.entries()].sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]));
  const isFlush = new Set(suits).size === 1;
  const uniq = [...new Set(ranks)];
  let isStraight = false;
  let high = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) {
      isStraight = true;
      high = uniq[0];
    } else if (JSON.stringify(uniq) === JSON.stringify([14, 5, 4, 3, 2])) {
      isStraight = true;
      high = 5;
    }
  }
  const freqs = entries.map((e) => e[1]).sort((a, b) => b - a);
  const kickers = entries.map((e) => e[0]);
  if (isStraight && isFlush) return [8, high];
  if (freqs[0] === 4) return [7, ...kickers];
  if (freqs[0] === 3 && freqs[1] === 2) return [6, ...kickers];
  if (isFlush) return [5, ...ranks];
  if (isStraight) return [4, high];
  if (freqs[0] === 3) return [3, ...kickers];
  if (freqs[0] === 2 && freqs[1] === 2) return [2, ...kickers];
  if (freqs[0] === 2) return [1, ...kickers];
  return [0, ...ranks];
}

function cmpScore(a: Score, b: Score): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

export function bestHand(holeCards: Card[], communityCards: Card[]): Score {
  const all = [...holeCards, ...communityCards];
  let best: Score | undefined;
  for (let a = 0; a < all.length - 4; a += 1) {
    for (let b = a + 1; b < all.length - 3; b += 1) {
      for (let c = b + 1; c < all.length - 2; c += 1) {
        for (let d = c + 1; d < all.length - 1; d += 1) {
          for (let e = d + 1; e < all.length; e += 1) {
            const score = evalFive([all[a], all[b], all[c], all[d], all[e]]);
            if (!best || cmpScore(score, best) > 0) best = score;
          }
        }
      }
    }
  }
  if (!best) throw new Error("Cannot evaluate empty hand");
  return best;
}

const RAKE_PERCENT = 0.05;
const RAKE_CAP_MULTIPLIER = 3;

function calculateRake(potTotal: number, bigBlind: number): number {
  if (potTotal <= bigBlind) return 0;
  const raw = Math.floor(potTotal * RAKE_PERCENT);
  const cap = bigBlind * RAKE_CAP_MULTIPLIER;
  return Math.min(raw, cap);
}

export function resolveShowdown(state: PokerGameState): GameResult {
  const pots = computeSidePots(state.players);
  const totalPot = pots.reduce((s, p) => s + p.amount, 0);
  const rake = calculateRake(totalPot, state.bigBlind);
  let rakeRemaining = rake;

  const scoreByPlayer = new Map<string, Score>();
  for (const p of state.players) {
    if (p.status === "folded") continue;
    scoreByPlayer.set(p.playerId, bestHand(p.holeCards, state.communityCards));
  }

  const winnersMap = new Map<string, number>();
  const potDistribution = pots.map((pot) => {
    let topPlayers: string[] = [];
    let topScore: Score | undefined;
    for (const pid of pot.eligiblePlayerIds) {
      const score = scoreByPlayer.get(pid);
      if (!score) continue;
      if (!topScore || cmpScore(score, topScore) > 0) {
        topScore = score;
        topPlayers = [pid];
      } else if (cmpScore(score, topScore) === 0) {
        topPlayers.push(pid);
      }
    }
    const potRake = Math.min(rakeRemaining, Math.floor(pot.amount * RAKE_PERCENT));
    rakeRemaining -= potRake;
    const distributable = pot.amount - potRake;
    const split = topPlayers.length > 0 ? Math.floor(distributable / topPlayers.length) : 0;
    for (const pid of topPlayers) {
      winnersMap.set(pid, (winnersMap.get(pid) ?? 0) + split);
    }
    return {
      pot_id: pot.potId,
      amount: pot.amount,
      eligible_players: pot.eligiblePlayerIds,
      winner_ids: topPlayers
    };
  });

  for (const [pid, won] of winnersMap) {
    const p = state.players.find(pl => pl.playerId === pid);
    if (p) p.stack += won;
  }

  return {
    action: "game_result",
    payload: {
      game_id: state.gameId,
      winners: [...winnersMap.entries()].map(([player_id, chips_won]) => ({ player_id, chips_won })),
      pot_distribution: potDistribution,
      showdown_hands: state.players
        .filter((p) => p.status !== "folded")
        .map((p) => ({ player_id: p.playerId, cards: [...p.holeCards, ...state.communityCards] })),
      rake
    }
  };
}

export interface TransitionResult {
  state: PokerGameState;
  finished: boolean;
  outboundRequests: ConnectorSendEvent[];
  result?: GameResult;
}

function advanceStreet(next: PokerGameState): void {
  const ns = nextState(next.state);
  next.state = ns;
  resetRoundBets(next);
  if (ns === "flop") next.communityCards.push(...draw(next, 3));
  if (ns === "turn") next.communityCards.push(...draw(next, 1));
  if (ns === "river") next.communityCards.push(...draw(next, 1));
}

export function transition(state: PokerGameState, playerId?: string, action?: PlayerAction["payload"]): TransitionResult {
  let next = structuredClone(state);
  if (playerId && action) {
    next = applyAction(next, playerId, action);
  }

  const onlyOneLeft = next.players.filter((p) => p.status === "active" || p.status === "all_in").length <= 1;
  if (onlyOneLeft) {
    next.state = "end";
    const lone = next.players.find((p) => p.status === "active" || p.status === "all_in");
    const rake = calculateRake(next.potTotal, next.bigBlind);
    const afterRake = next.potTotal - rake;
    if (lone) lone.stack += afterRake;
    const result: GameResult = {
      action: "game_result",
      payload: {
        game_id: next.gameId,
        winners: lone ? [{ player_id: lone.playerId, chips_won: afterRake }] : [],
        pot_distribution: [
          {
            pot_id: "pot-1",
            amount: next.potTotal,
            eligible_players: lone ? [lone.playerId] : [],
            winner_ids: lone ? [lone.playerId] : []
          }
        ],
        showdown_hands: [],
        rake
      }
    };
    return { state: next, finished: true, outboundRequests: [], result };
  }

  if (isRoundDone(next)) {
    if (next.state === "river") {
      next.state = "showdown";
      const result = resolveShowdown(next);
      next.state = "end";
      return { state: next, finished: true, outboundRequests: [], result };
    }
    advanceStreet(next);
  }

  const actor = nextActor(next);
  next.currentTurnPlayerId = actor?.playerId;
  if (!actor || !["preflop", "flop", "turn", "river"].includes(next.state)) {
    return { state: next, finished: false, outboundRequests: [] };
  }

  const request = requestForPlayer(next, actor);
  return { state: next, finished: false, outboundRequests: [request] };
}

export function createInitialState(input: {
  gameId: string;
  tableId: string;
  dealerSeat: number;
  smallBlind: number;
  bigBlind: number;
  players: Array<{ playerId: string; sessionKey: string; seat: number; stack: number }>;
}): PokerGameState {
  const deck = shuffle(createDeck());
  const players: PlayerState[] = [...input.players]
    .sort((a, b) => a.seat - b.seat)
    .map((p) => ({
      playerId: p.playerId,
      sessionKey: p.sessionKey,
      seat: p.seat,
      stack: p.stack,
      betThisRound: 0,
      totalContributed: 0,
      status: "active",
      holeCards: []
    }));

  for (const p of players) {
    p.holeCards = [deck.shift()!, deck.shift()!];
  }

  const state: PokerGameState = {
    gameId: input.gameId,
    tableId: input.tableId,
    state: "preflop",
    dealerSeat: input.dealerSeat,
    smallBlind: input.smallBlind,
    bigBlind: input.bigBlind,
    potTotal: 0,
    currentBet: input.bigBlind,
    minRaise: input.bigBlind,
    players,
    deck,
    communityCards: [],
    actedPlayerIds: [],
    actionLog: []
  };

  const sorted = [...players].sort((a, b) => a.seat - b.seat);
  const dealerIdx = sorted.findIndex((p) => p.seat === input.dealerSeat);
  const sb = sorted[(dealerIdx + 1) % sorted.length];
  const bb = sorted[(dealerIdx + 2) % sorted.length];
  const sbAmount = Math.min(input.smallBlind, sb.stack);
  const bbAmount = Math.min(input.bigBlind, bb.stack);

  sb.stack -= sbAmount;
  bb.stack -= bbAmount;
  sb.betThisRound += sbAmount;
  bb.betThisRound += bbAmount;
  sb.totalContributed += sbAmount;
  bb.totalContributed += bbAmount;
  state.potTotal = sbAmount + bbAmount;
  state.currentBet = bb.betThisRound;
  state.currentTurnPlayerId = sorted[(dealerIdx + 3) % sorted.length]?.playerId;
  return state;
}
