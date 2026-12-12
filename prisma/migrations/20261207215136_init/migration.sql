-- CreateEnum
CREATE TYPE "Difficulty" AS ENUM ('EASY', 'MEDIUM', 'HARD');

-- CreateEnum
CREATE TYPE "QuestionType" AS ENUM ('MULTIPLE_CHOICE');

-- CreateEnum
CREATE TYPE "RoomStatus" AS ENUM ('WAITING', 'IN_PROGRESS', 'FINISHED', 'CLOSED');

-- CreateEnum
CREATE TYPE "RoomEndReason" AS ENUM ('COMPLETED', 'HOST_ENDED', 'ABANDONED', 'SERVER_RESTART');

-- CreateEnum
CREATE TYPE "GamePhase" AS ENUM ('MAIN', 'SHOOTOUT');

-- CreateEnum
CREATE TYPE "DecidedBy" AS ENUM ('SCORE', 'SHOOTOUT', 'SHARED');

-- CreateEnum
CREATE TYPE "PlayerStatus" AS ENUM ('ACTIVE', 'LEFT');

-- CreateEnum
CREATE TYPE "ConnectionStatus" AS ENUM ('CONNECTED', 'DISCONNECTED');

-- CreateEnum
CREATE TYPE "ShootoutStatus" AS ENUM ('NONE', 'CONTENDER', 'OUT', 'WINNER');

-- CreateEnum
CREATE TYPE "GameQuestionStatus" AS ENUM ('PENDING', 'ACTIVE', 'ANSWERED', 'UNANSWERED');

-- CreateEnum
CREATE TYPE "QuestionEndReason" AS ENUM ('CORRECT_ANSWER', 'TIMEOUT', 'ALL_LOCKED_OUT', 'GAME_ENDED');

-- CreateEnum
CREATE TYPE "AnswerStatus" AS ENUM ('CORRECT', 'WRONG');

-- CreateTable
CREATE TABLE "Category" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,

    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Question" (
    "id" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "seedKey" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "difficulty" "Difficulty" NOT NULL,
    "type" "QuestionType" NOT NULL DEFAULT 'MULTIPLE_CHOICE',
    "explanation" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "Question_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuestionOption" (
    "id" UUID NOT NULL,
    "questionId" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "isCorrect" BOOLEAN NOT NULL,

    CONSTRAINT "QuestionOption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GameRoom" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "hostPlayerId" UUID,
    "status" "RoomStatus" NOT NULL DEFAULT 'WAITING',
    "phase" "GamePhase" NOT NULL DEFAULT 'MAIN',
    "endReason" "RoomEndReason",
    "decidedBy" "DecidedBy",
    "categoryId" UUID,
    "questionCount" INTEGER NOT NULL DEFAULT 10,
    "questionDurationSec" INTEGER NOT NULL DEFAULT 20,
    "revealDurationSec" INTEGER NOT NULL DEFAULT 4,
    "maxPlayers" INTEGER NOT NULL DEFAULT 12,
    "currentQuestionIndex" INTEGER NOT NULL DEFAULT 0,
    "nextQuestionAt" TIMESTAMP(3),
    "stateVersion" INTEGER NOT NULL DEFAULT 0,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "GameRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GamePlayer" (
    "id" UUID NOT NULL,
    "roomId" UUID NOT NULL,
    "displayName" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "isHost" BOOLEAN NOT NULL DEFAULT false,
    "joinOrder" INTEGER NOT NULL,
    "score" INTEGER NOT NULL DEFAULT 0,
    "status" "PlayerStatus" NOT NULL DEFAULT 'ACTIVE',
    "connectionStatus" "ConnectionStatus" NOT NULL DEFAULT 'CONNECTED',
    "shootoutStatus" "ShootoutStatus" NOT NULL DEFAULT 'NONE',
    "shootoutPoints" INTEGER NOT NULL DEFAULT 0,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GamePlayer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GameQuestion" (
    "id" UUID NOT NULL,
    "roomId" UUID NOT NULL,
    "questionId" UUID,
    "position" INTEGER NOT NULL,
    "phase" "GamePhase" NOT NULL DEFAULT 'MAIN',
    "shootoutQuestion" INTEGER,
    "status" "GameQuestionStatus" NOT NULL DEFAULT 'PENDING',
    "endReason" "QuestionEndReason",
    "snapshot" JSONB NOT NULL,
    "winnerPlayerId" UUID,
    "startedAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "GameQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnswerSubmission" (
    "id" UUID NOT NULL,
    "gameQuestionId" UUID NOT NULL,
    "playerId" UUID NOT NULL,
    "selectedOptionId" TEXT NOT NULL,
    "status" "AnswerStatus" NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "responseTimeMs" INTEGER NOT NULL,

    CONSTRAINT "AnswerSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Category_name_key" ON "Category"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Question_seedKey_key" ON "Question"("seedKey");

-- CreateIndex
CREATE INDEX "Question_categoryId_isActive_idx" ON "Question"("categoryId", "isActive");

-- CreateIndex
CREATE INDEX "QuestionOption_questionId_idx" ON "QuestionOption"("questionId");

-- CreateIndex
CREATE UNIQUE INDEX "GameRoom_code_key" ON "GameRoom"("code");

-- CreateIndex
CREATE UNIQUE INDEX "GameRoom_hostPlayerId_key" ON "GameRoom"("hostPlayerId");

-- CreateIndex
CREATE INDEX "GameRoom_status_lastActivityAt_idx" ON "GameRoom"("status", "lastActivityAt");

-- CreateIndex
CREATE UNIQUE INDEX "GamePlayer_tokenHash_key" ON "GamePlayer"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "GamePlayer_roomId_normalizedName_key" ON "GamePlayer"("roomId", "normalizedName");

-- CreateIndex
CREATE UNIQUE INDEX "GameQuestion_roomId_position_key" ON "GameQuestion"("roomId", "position");

-- CreateIndex
CREATE INDEX "AnswerSubmission_playerId_idx" ON "AnswerSubmission"("playerId");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerSubmission_gameQuestionId_playerId_key" ON "AnswerSubmission"("gameQuestionId", "playerId");

-- AddForeignKey
ALTER TABLE "Question" ADD CONSTRAINT "Question_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuestionOption" ADD CONSTRAINT "QuestionOption_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "Question"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameRoom" ADD CONSTRAINT "GameRoom_hostPlayerId_fkey" FOREIGN KEY ("hostPlayerId") REFERENCES "GamePlayer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameRoom" ADD CONSTRAINT "GameRoom_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GamePlayer" ADD CONSTRAINT "GamePlayer_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "GameRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameQuestion" ADD CONSTRAINT "GameQuestion_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "GameRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameQuestion" ADD CONSTRAINT "GameQuestion_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "Question"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GameQuestion" ADD CONSTRAINT "GameQuestion_winnerPlayerId_fkey" FOREIGN KEY ("winnerPlayerId") REFERENCES "GamePlayer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnswerSubmission" ADD CONSTRAINT "AnswerSubmission_gameQuestionId_fkey" FOREIGN KEY ("gameQuestionId") REFERENCES "GameQuestion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnswerSubmission" ADD CONSTRAINT "AnswerSubmission_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "GamePlayer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
