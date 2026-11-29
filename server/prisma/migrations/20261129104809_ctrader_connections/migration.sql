-- AlterEnum
ALTER TYPE "TradeSource" ADD VALUE 'CTRADER';

-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "connectionId" TEXT;

-- CreateTable
CREATE TABLE "broker_connections" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" "AccountProvider" NOT NULL,
    "credentialsEncrypted" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "broker_connections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "broker_connections_userId_idx" ON "broker_connections"("userId");

-- CreateIndex
CREATE INDEX "accounts_connectionId_idx" ON "accounts"("connectionId");

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "broker_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "broker_connections" ADD CONSTRAINT "broker_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
