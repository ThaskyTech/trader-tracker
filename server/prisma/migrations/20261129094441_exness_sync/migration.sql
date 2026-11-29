-- AlterEnum
ALTER TYPE "AccountProvider" ADD VALUE 'EXNESS';

-- AlterEnum
ALTER TYPE "TradeSource" ADD VALUE 'EXNESS';

-- AlterTable
ALTER TABLE "positions" ALTER COLUMN "unrealizedPnl" DROP NOT NULL,
ALTER COLUMN "unrealizedPnlUsd" DROP NOT NULL;
