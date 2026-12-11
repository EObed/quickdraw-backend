-- CreateEnum
CREATE TYPE "PlayerRole" AS ENUM ('player', 'spectator');

-- AlterTable
ALTER TABLE "GamePlayer" ADD COLUMN     "role" "PlayerRole" NOT NULL DEFAULT 'player';
