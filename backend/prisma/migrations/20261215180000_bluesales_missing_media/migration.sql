ALTER TABLE "BluesalesOrderInfo"
    ADD COLUMN "archiveMissingDays" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "archiveLastMissingAt" TIMESTAMP(3);
