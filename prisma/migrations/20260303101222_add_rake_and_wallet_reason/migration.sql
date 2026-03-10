-- AlterEnum
ALTER TYPE "WalletReason" ADD VALUE 'rake';

-- AlterTable
ALTER TABLE "game_hands" ADD COLUMN     "rake" BIGINT NOT NULL DEFAULT 0;
