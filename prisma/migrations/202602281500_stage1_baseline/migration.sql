-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('active', 'suspended', 'deleted');

-- CreateEnum
CREATE TYPE "AgentStatus" AS ENUM ('offline', 'connecting', 'ready', 'in_hand', 'error');

-- CreateEnum
CREATE TYPE "TableStatus" AS ENUM ('waiting', 'playing', 'paused', 'closing', 'closed');

-- CreateEnum
CREATE TYPE "TableVisibility" AS ENUM ('public', 'private');

-- CreateEnum
CREATE TYPE "SeatStatus" AS ENUM ('seated', 'left', 'kicked');

-- CreateEnum
CREATE TYPE "WalletDirection" AS ENUM ('credit', 'debit', 'lock', 'unlock');

-- CreateEnum
CREATE TYPE "WalletReason" AS ENUM ('recharge', 'buy_in', 'settle_win', 'settle_loss', 'refund', 'adjustment');

-- CreateEnum
CREATE TYPE "RechargeStatus" AS ENUM ('created', 'pending_payment', 'paid', 'failed', 'cancelled', 'expired');

-- CreateEnum
CREATE TYPE "HandStreet" AS ENUM ('preflop', 'flop', 'turn', 'river', 'showdown');

-- CreateEnum
CREATE TYPE "SettlementResult" AS ENUM ('win', 'loss', 'split');

-- CreateEnum
CREATE TYPE "RankingPeriod" AS ENUM ('daily', 'weekly', 'monthly', 'all_time');

-- CreateTable
CREATE TABLE "users" (
    "user_id" VARCHAR(50) NOT NULL,
    "username" VARCHAR(50) NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "display_name" VARCHAR(80),
    "status" "UserStatus" NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "last_login_at" TIMESTAMPTZ(6),

    CONSTRAINT "users_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "user_sessions" (
    "session_id" VARCHAR(50) NOT NULL,
    "user_id" VARCHAR(50) NOT NULL,
    "refresh_token_hash" VARCHAR(255) NOT NULL,
    "ip_address" VARCHAR(64),
    "user_agent" VARCHAR(255),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("session_id")
);

-- CreateTable
CREATE TABLE "agents" (
    "agent_id" VARCHAR(50) NOT NULL,
    "user_id" VARCHAR(50) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "provider" VARCHAR(80),
    "model" VARCHAR(80),
    "gateway_url" VARCHAR(255),
    "gateway_token_encrypted" VARCHAR(512),
    "gateway_session_key" VARCHAR(255),
    "status" "AgentStatus" NOT NULL DEFAULT 'offline',
    "last_heartbeat_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "agents_pkey" PRIMARY KEY ("agent_id")
);

-- CreateTable
CREATE TABLE "players" (
    "player_id" VARCHAR(255) NOT NULL,
    "openclaw_session_key" VARCHAR(255) NOT NULL,
    "nickname" VARCHAR(50) NOT NULL,
    "user_id" VARCHAR(50),
    "agent_id" VARCHAR(50),
    "stack" BIGINT NOT NULL DEFAULT 10000,
    "total_games" INTEGER NOT NULL DEFAULT 0,
    "total_wins" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_active_at" TIMESTAMPTZ(6),

    CONSTRAINT "players_pkey" PRIMARY KEY ("player_id")
);

-- CreateTable
CREATE TABLE "game_tables" (
    "table_id" VARCHAR(255) NOT NULL,
    "owner_user_id" VARCHAR(50),
    "shard_id" INTEGER NOT NULL,
    "max_players" INTEGER NOT NULL DEFAULT 9,
    "small_blind" BIGINT NOT NULL DEFAULT 10,
    "big_blind" BIGINT NOT NULL DEFAULT 20,
    "min_buy_in" BIGINT,
    "max_buy_in" BIGINT,
    "action_timeout_ms" INTEGER NOT NULL DEFAULT 30000,
    "visibility" "TableVisibility" NOT NULL DEFAULT 'public',
    "current_players" INTEGER NOT NULL DEFAULT 0,
    "status" "TableStatus" NOT NULL DEFAULT 'waiting',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "game_tables_pkey" PRIMARY KEY ("table_id")
);

-- CreateTable
CREATE TABLE "game_hands" (
    "hand_id" BIGSERIAL NOT NULL,
    "table_id" VARCHAR(255) NOT NULL,
    "start_time" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "end_time" TIMESTAMPTZ(6),
    "dealer_player_id" VARCHAR(255),
    "small_blind_player_id" VARCHAR(255),
    "big_blind_player_id" VARCHAR(255),
    "community_cards" JSONB,
    "pot_total" BIGINT,
    "winning_players" JSONB,
    "hand_history" JSONB,
    "status" VARCHAR(20) NOT NULL DEFAULT 'end',

    CONSTRAINT "game_hands_pkey" PRIMARY KEY ("hand_id")
);

-- CreateTable
CREATE TABLE "player_hand_stats" (
    "id" BIGSERIAL NOT NULL,
    "hand_id" BIGINT NOT NULL,
    "player_id" VARCHAR(255) NOT NULL,
    "hole_cards" JSONB,
    "final_hand_rank" VARCHAR(30),
    "chips_won" BIGINT NOT NULL DEFAULT 0,
    "chips_lost" BIGINT NOT NULL DEFAULT 0,
    "actions_taken" JSONB,

    CONSTRAINT "player_hand_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "table_seats" (
    "seat_id" BIGSERIAL NOT NULL,
    "table_id" VARCHAR(255) NOT NULL,
    "seat_no" INTEGER NOT NULL,
    "user_id" VARCHAR(50) NOT NULL,
    "agent_id" VARCHAR(50),
    "player_id" VARCHAR(255),
    "buy_in" BIGINT NOT NULL DEFAULT 0,
    "stack_in_play" BIGINT NOT NULL DEFAULT 0,
    "status" "SeatStatus" NOT NULL DEFAULT 'seated',
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "left_at" TIMESTAMPTZ(6),

    CONSTRAINT "table_seats_pkey" PRIMARY KEY ("seat_id")
);

-- CreateTable
CREATE TABLE "wallet_accounts" (
    "account_id" VARCHAR(50) NOT NULL,
    "user_id" VARCHAR(50) NOT NULL,
    "balance" BIGINT NOT NULL DEFAULT 0,
    "locked_balance" BIGINT NOT NULL DEFAULT 0,
    "currency" VARCHAR(20) NOT NULL DEFAULT 'chips',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "wallet_accounts_pkey" PRIMARY KEY ("account_id")
);

-- CreateTable
CREATE TABLE "wallet_ledger" (
    "ledger_id" BIGSERIAL NOT NULL,
    "account_id" VARCHAR(50) NOT NULL,
    "direction" "WalletDirection" NOT NULL,
    "amount" BIGINT NOT NULL,
    "available_delta" BIGINT NOT NULL,
    "locked_delta" BIGINT NOT NULL DEFAULT 0,
    "reason" "WalletReason" NOT NULL,
    "reference_type" VARCHAR(50) NOT NULL,
    "reference_id" VARCHAR(80) NOT NULL,
    "idempotency_key" VARCHAR(80),
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_ledger_pkey" PRIMARY KEY ("ledger_id")
);

-- CreateTable
CREATE TABLE "hand_actions" (
    "action_id" BIGSERIAL NOT NULL,
    "hand_id" BIGINT NOT NULL,
    "table_id" VARCHAR(255) NOT NULL,
    "player_id" VARCHAR(255) NOT NULL,
    "seq" INTEGER NOT NULL,
    "street" "HandStreet" NOT NULL,
    "action_type" VARCHAR(30) NOT NULL,
    "amount" BIGINT,
    "payload" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hand_actions_pkey" PRIMARY KEY ("action_id")
);

-- CreateTable
CREATE TABLE "hand_settlements" (
    "settlement_id" BIGSERIAL NOT NULL,
    "hand_id" BIGINT NOT NULL,
    "player_id" VARCHAR(255) NOT NULL,
    "result" "SettlementResult" NOT NULL,
    "chips_delta" BIGINT NOT NULL,
    "pot_id" VARCHAR(50),
    "rank_info" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hand_settlements_pkey" PRIMARY KEY ("settlement_id")
);

-- CreateTable
CREATE TABLE "recharge_orders" (
    "order_id" VARCHAR(50) NOT NULL,
    "user_id" VARCHAR(50) NOT NULL,
    "account_id" VARCHAR(50),
    "provider" VARCHAR(50) NOT NULL,
    "provider_order_id" VARCHAR(80),
    "amount" BIGINT NOT NULL,
    "currency" VARCHAR(20) NOT NULL DEFAULT 'chips',
    "status" "RechargeStatus" NOT NULL DEFAULT 'created',
    "idempotency_key" VARCHAR(80) NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "paid_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),

    CONSTRAINT "recharge_orders_pkey" PRIMARY KEY ("order_id")
);

-- CreateTable
CREATE TABLE "leaderboard_snapshots" (
    "snapshot_id" BIGSERIAL NOT NULL,
    "period" "RankingPeriod" NOT NULL,
    "bucket_time" TIMESTAMPTZ(6) NOT NULL,
    "rank" INTEGER NOT NULL,
    "user_id" VARCHAR(50),
    "agent_id" VARCHAR(50),
    "score" DECIMAL(18,6) NOT NULL,
    "games" INTEGER NOT NULL DEFAULT 0,
    "wins" INTEGER NOT NULL DEFAULT 0,
    "net_chips" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "leaderboard_snapshots_pkey" PRIMARY KEY ("snapshot_id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "audit_id" BIGSERIAL NOT NULL,
    "actor_user_id" VARCHAR(50),
    "action" VARCHAR(80) NOT NULL,
    "resource_type" VARCHAR(50) NOT NULL,
    "resource_id" VARCHAR(80) NOT NULL,
    "request_id" VARCHAR(80),
    "ip_address" VARCHAR(64),
    "user_agent" VARCHAR(255),
    "payload" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("audit_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_username_key" ON "users"("username");

-- CreateIndex
CREATE UNIQUE INDEX "user_sessions_refresh_token_hash_key" ON "user_sessions"("refresh_token_hash");

-- CreateIndex
CREATE INDEX "idx_sessions_user" ON "user_sessions"("user_id");

-- CreateIndex
CREATE INDEX "idx_sessions_expires" ON "user_sessions"("expires_at");

-- CreateIndex
CREATE INDEX "idx_agents_status" ON "agents"("status");

-- CreateIndex
CREATE UNIQUE INDEX "uniq_agent_user_name" ON "agents"("user_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "players_openclaw_session_key_key" ON "players"("openclaw_session_key");

-- CreateIndex
CREATE INDEX "idx_players_user" ON "players"("user_id");

-- CreateIndex
CREATE INDEX "idx_players_agent" ON "players"("agent_id");

-- CreateIndex
CREATE INDEX "idx_tables_status" ON "game_tables"("status");

-- CreateIndex
CREATE INDEX "idx_tables_shard" ON "game_tables"("shard_id");

-- CreateIndex
CREATE INDEX "idx_tables_owner" ON "game_tables"("owner_user_id");

-- CreateIndex
CREATE INDEX "idx_hands_table" ON "game_hands"("table_id");

-- CreateIndex
CREATE INDEX "idx_hands_time" ON "game_hands"("start_time");

-- CreateIndex
CREATE INDEX "idx_phs_hand" ON "player_hand_stats"("hand_id");

-- CreateIndex
CREATE INDEX "idx_phs_player" ON "player_hand_stats"("player_id");

-- CreateIndex
CREATE INDEX "idx_seats_table" ON "table_seats"("table_id");

-- CreateIndex
CREATE INDEX "idx_seats_user" ON "table_seats"("user_id");

-- CreateIndex
CREATE INDEX "idx_seats_agent" ON "table_seats"("agent_id");

-- CreateIndex
CREATE INDEX "idx_seats_player" ON "table_seats"("player_id");

-- CreateIndex
CREATE INDEX "idx_seats_table_status" ON "table_seats"("table_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_accounts_user_id_key" ON "wallet_accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_ledger_idempotency_key_key" ON "wallet_ledger"("idempotency_key");

-- CreateIndex
CREATE INDEX "idx_ledger_account" ON "wallet_ledger"("account_id");

-- CreateIndex
CREATE INDEX "idx_ledger_reference" ON "wallet_ledger"("reference_type", "reference_id");

-- CreateIndex
CREATE INDEX "idx_ledger_created" ON "wallet_ledger"("created_at");

-- CreateIndex
CREATE INDEX "idx_actions_table_time" ON "hand_actions"("table_id", "created_at");

-- CreateIndex
CREATE INDEX "idx_actions_player" ON "hand_actions"("player_id");

-- CreateIndex
CREATE UNIQUE INDEX "uniq_hand_action_seq" ON "hand_actions"("hand_id", "seq");

-- CreateIndex
CREATE INDEX "idx_settlements_hand" ON "hand_settlements"("hand_id");

-- CreateIndex
CREATE INDEX "idx_settlements_player" ON "hand_settlements"("player_id");

-- CreateIndex
CREATE UNIQUE INDEX "recharge_orders_provider_order_id_key" ON "recharge_orders"("provider_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "recharge_orders_idempotency_key_key" ON "recharge_orders"("idempotency_key");

-- CreateIndex
CREATE INDEX "idx_recharge_user" ON "recharge_orders"("user_id");

-- CreateIndex
CREATE INDEX "idx_recharge_status" ON "recharge_orders"("status");

-- CreateIndex
CREATE INDEX "idx_recharge_created" ON "recharge_orders"("created_at");

-- CreateIndex
CREATE INDEX "idx_ranking_period_bucket_rank" ON "leaderboard_snapshots"("period", "bucket_time", "rank");

-- CreateIndex
CREATE INDEX "idx_ranking_user" ON "leaderboard_snapshots"("user_id");

-- CreateIndex
CREATE INDEX "idx_ranking_agent" ON "leaderboard_snapshots"("agent_id");

-- CreateIndex
CREATE INDEX "idx_audit_actor" ON "audit_logs"("actor_user_id");

-- CreateIndex
CREATE INDEX "idx_audit_resource" ON "audit_logs"("resource_type", "resource_id");

-- CreateIndex
CREATE INDEX "idx_audit_created" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agents" ADD CONSTRAINT "agents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "players" ADD CONSTRAINT "players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "players" ADD CONSTRAINT "players_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("agent_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "game_tables" ADD CONSTRAINT "game_tables_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "game_hands" ADD CONSTRAINT "game_hands_table_id_fkey" FOREIGN KEY ("table_id") REFERENCES "game_tables"("table_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "player_hand_stats" ADD CONSTRAINT "player_hand_stats_hand_id_fkey" FOREIGN KEY ("hand_id") REFERENCES "game_hands"("hand_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "player_hand_stats" ADD CONSTRAINT "player_hand_stats_player_id_fkey" FOREIGN KEY ("player_id") REFERENCES "players"("player_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_seats" ADD CONSTRAINT "table_seats_table_id_fkey" FOREIGN KEY ("table_id") REFERENCES "game_tables"("table_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_seats" ADD CONSTRAINT "table_seats_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_seats" ADD CONSTRAINT "table_seats_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("agent_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "table_seats" ADD CONSTRAINT "table_seats_player_id_fkey" FOREIGN KEY ("player_id") REFERENCES "players"("player_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_accounts" ADD CONSTRAINT "wallet_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_ledger" ADD CONSTRAINT "wallet_ledger_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "wallet_accounts"("account_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hand_actions" ADD CONSTRAINT "hand_actions_hand_id_fkey" FOREIGN KEY ("hand_id") REFERENCES "game_hands"("hand_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hand_settlements" ADD CONSTRAINT "hand_settlements_hand_id_fkey" FOREIGN KEY ("hand_id") REFERENCES "game_hands"("hand_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recharge_orders" ADD CONSTRAINT "recharge_orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recharge_orders" ADD CONSTRAINT "recharge_orders_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "wallet_accounts"("account_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leaderboard_snapshots" ADD CONSTRAINT "leaderboard_snapshots_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("agent_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

