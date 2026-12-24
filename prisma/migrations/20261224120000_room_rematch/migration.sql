-- AlterTable
ALTER TABLE "GamePlayer" ADD COLUMN     "wins" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "GameRoom" ADD COLUMN     "gameNumber" INTEGER NOT NULL DEFAULT 1;
