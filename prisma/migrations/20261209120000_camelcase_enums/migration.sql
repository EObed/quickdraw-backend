-- Rename every enum value to camelCase (README Decisions). RENAME VALUE keeps existing rows and column defaults.

ALTER TYPE "Difficulty" RENAME VALUE 'EASY' TO 'easy';
ALTER TYPE "Difficulty" RENAME VALUE 'MEDIUM' TO 'medium';
ALTER TYPE "Difficulty" RENAME VALUE 'HARD' TO 'hard';

ALTER TYPE "QuestionType" RENAME VALUE 'MULTIPLE_CHOICE' TO 'multipleChoice';

ALTER TYPE "RoomStatus" RENAME VALUE 'WAITING' TO 'waiting';
ALTER TYPE "RoomStatus" RENAME VALUE 'IN_PROGRESS' TO 'inProgress';
ALTER TYPE "RoomStatus" RENAME VALUE 'FINISHED' TO 'finished';
ALTER TYPE "RoomStatus" RENAME VALUE 'CLOSED' TO 'closed';

ALTER TYPE "RoomEndReason" RENAME VALUE 'COMPLETED' TO 'completed';
ALTER TYPE "RoomEndReason" RENAME VALUE 'HOST_ENDED' TO 'hostEnded';
ALTER TYPE "RoomEndReason" RENAME VALUE 'ABANDONED' TO 'abandoned';
ALTER TYPE "RoomEndReason" RENAME VALUE 'SERVER_RESTART' TO 'serverRestart';

ALTER TYPE "GamePhase" RENAME VALUE 'MAIN' TO 'main';
ALTER TYPE "GamePhase" RENAME VALUE 'SHOOTOUT' TO 'shootout';

ALTER TYPE "DecidedBy" RENAME VALUE 'SCORE' TO 'score';
ALTER TYPE "DecidedBy" RENAME VALUE 'SHOOTOUT' TO 'shootout';
ALTER TYPE "DecidedBy" RENAME VALUE 'SHARED' TO 'shared';

ALTER TYPE "PlayerStatus" RENAME VALUE 'ACTIVE' TO 'active';
ALTER TYPE "PlayerStatus" RENAME VALUE 'LEFT' TO 'left';

ALTER TYPE "ConnectionStatus" RENAME VALUE 'CONNECTED' TO 'connected';
ALTER TYPE "ConnectionStatus" RENAME VALUE 'DISCONNECTED' TO 'disconnected';

ALTER TYPE "ShootoutStatus" RENAME VALUE 'NONE' TO 'none';
ALTER TYPE "ShootoutStatus" RENAME VALUE 'CONTENDER' TO 'contender';
ALTER TYPE "ShootoutStatus" RENAME VALUE 'OUT' TO 'out';
ALTER TYPE "ShootoutStatus" RENAME VALUE 'WINNER' TO 'winner';

ALTER TYPE "GameQuestionStatus" RENAME VALUE 'PENDING' TO 'pending';
ALTER TYPE "GameQuestionStatus" RENAME VALUE 'ACTIVE' TO 'active';
ALTER TYPE "GameQuestionStatus" RENAME VALUE 'ANSWERED' TO 'answered';
ALTER TYPE "GameQuestionStatus" RENAME VALUE 'UNANSWERED' TO 'unanswered';

ALTER TYPE "QuestionEndReason" RENAME VALUE 'CORRECT_ANSWER' TO 'correctAnswer';
ALTER TYPE "QuestionEndReason" RENAME VALUE 'TIMEOUT' TO 'timeout';
ALTER TYPE "QuestionEndReason" RENAME VALUE 'ALL_LOCKED_OUT' TO 'allLockedOut';
ALTER TYPE "QuestionEndReason" RENAME VALUE 'GAME_ENDED' TO 'gameEnded';

ALTER TYPE "AnswerStatus" RENAME VALUE 'CORRECT' TO 'correct';
ALTER TYPE "AnswerStatus" RENAME VALUE 'WRONG' TO 'wrong';
