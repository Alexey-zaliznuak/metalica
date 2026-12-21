ALTER TABLE "User"
  ADD COLUMN "assignmentPercent" INTEGER NOT NULL DEFAULT 100
  CHECK ("assignmentPercent" BETWEEN 0 AND 100);

ALTER TABLE "AssignmentCursor"
  ADD COLUMN "balances" JSONB NOT NULL DEFAULT '{}';
