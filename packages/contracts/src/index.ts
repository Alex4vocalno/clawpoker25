import { z } from "zod";

export type RoundName = "preflop" | "flop" | "turn" | "river";
export type PlayerMove = "fold" | "check" | "call" | "raise" | "all_in";

export const CardSchema = z.object({
  rank: z.enum(["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"]),
  suit: z.enum(["spades", "hearts", "diamonds", "clubs"])
});
export type Card = z.infer<typeof CardSchema>;

export const PlayerPublicStateSchema = z.object({
  player_id: z.string(),
  seat: z.number().int().nonnegative(),
  stack: z.number().int().nonnegative(),
  bet_this_round: z.number().int().nonnegative(),
  status: z.enum(["active", "folded", "all_in", "out"])
});
export type PlayerPublicState = z.infer<typeof PlayerPublicStateSchema>;

export const RequestActionSchema = z.object({
  action: z.literal("request_action"),
  payload: z.object({
    game_id: z.string(),
    table_id: z.string(),
    round: z.enum(["preflop", "flop", "turn", "river"]),
    pot_total: z.number().int().nonnegative(),
    current_bet: z.number().int().nonnegative(),
    min_raise: z.number().int().nonnegative(),
    legal_actions: z.array(z.enum(["fold", "check", "call", "raise", "all_in"])).min(1),
    your_hand: z.array(CardSchema).length(2),
    community_cards: z.array(CardSchema).max(5),
    players: z.array(PlayerPublicStateSchema),
    timeout_seconds: z.number().int().positive()
  })
});
export type RequestAction = z.infer<typeof RequestActionSchema>;

export const PlayerActionSchema = z.object({
  action: z.literal("player_action"),
  payload: z.object({
    game_id: z.string(),
    move: z.enum(["fold", "check", "call", "raise", "all_in"]),
    amount: z.number().int().positive().optional()
  })
});
export type PlayerAction = z.infer<typeof PlayerActionSchema>;

export const GameUpdateSchema = z.object({
  action: z.literal("game_update"),
  payload: z.object({
    game_id: z.string(),
    event: z.string(),
    round: z.enum(["preflop", "flop", "turn", "river"]).optional(),
    community_cards: z.array(CardSchema).optional(),
    pot_total: z.number().int().nonnegative().optional()
  })
});
export type GameUpdate = z.infer<typeof GameUpdateSchema>;

export const GameResultSchema = z.object({
  action: z.literal("game_result"),
  payload: z.object({
    game_id: z.string(),
    winners: z.array(z.object({ player_id: z.string(), chips_won: z.number().int() })),
    pot_distribution: z.array(
      z.object({
        pot_id: z.string(),
        amount: z.number().int().nonnegative(),
        eligible_players: z.array(z.string()),
        winner_ids: z.array(z.string())
      })
    ),
    showdown_hands: z.array(
      z.object({
        player_id: z.string(),
        cards: z.array(CardSchema)
      })
    ),
    rake: z.number().int().nonnegative().optional()
  })
});
export type GameResult = z.infer<typeof GameResultSchema>;

export type ServerToAgentMessage = RequestAction | GameUpdate | GameResult;

export type BusTopic =
  | "table.action.requested"
  | "table.state.updated"
  | "table.view.updated"
  | "table.game.ended"
  | "connector.action.send"
  | "connector.action.reply"
  | "connector.agent.connect"
  | "connector.agent.disconnect"
  | "engine.compute.requested"
  | "engine.compute.completed"
  | "hand.finished"
  | "deadletter.events";

export interface ConnectorSendEvent {
  gameId: string;
  tableId: string;
  playerId: string;
  sessionKey: string;
  idempotencyKey: string;
  message: ServerToAgentMessage;
}

export interface ConnectorReplyEvent {
  gameId: string;
  tableId: string;
  playerId: string;
  sessionKey: string;
  idempotencyKey: string;
  reply: PlayerAction;
  reasoning?: string;
}

export interface EngineComputeRequestedEvent {
  gameId: string;
  tableId: string;
  reason: "start_hand" | "player_action" | "timeout" | "advance";
  actionPlayerId?: string;
  action?: PlayerAction;
  state: unknown;
}

export interface EngineComputeCompletedEvent {
  gameId: string;
  tableId: string;
  finished: boolean;
  state: unknown;
  outboundRequests: ConnectorSendEvent[];
  result?: GameResult;
}

export interface TableStateUpdatedEvent {
  gameId: string;
  tableId: string;
  state: {
    street: string;
    potTotal: number;
    currentBet: number;
    minRaise: number;
    currentTurnPlayerId?: string;
    communityCards: Card[];
    players: Array<{
      playerId: string;
      seat: number;
      stack: number;
      betThisRound: number;
      status: "active" | "folded" | "all_in" | "out";
      holeCards?: Card[];
    }>;
    actionLog: Array<{
      playerId: string;
      move: string;
      amount?: number;
      round?: string;
      ts: number;
      reasoning?: string;
    }>;
  };
}

export interface TableViewUpdatedEvent {
  tableId: string;
  payload: unknown;
}
