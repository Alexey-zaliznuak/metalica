CREATE TYPE "OrderPaymentKind" AS ENUM ('PREPAYMENT', 'BALANCE');
CREATE TYPE "PaymentAttemptStatus" AS ENUM (
    'CREATING', 'PENDING', 'WAITING_FOR_CAPTURE', 'SUCCEEDED', 'CANCELED', 'REJECTED', 'REVIEW_REQUIRED'
);

CREATE TABLE "OrderPaymentLink" (
    "id" SERIAL NOT NULL,
    "token" UUID NOT NULL,
    "bsOrderId" INTEGER NOT NULL,
    "bsOrderNumber" TEXT NOT NULL,
    "kind" "OrderPaymentKind" NOT NULL,
    "amountKopecks" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderPaymentLink_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrderPaymentLink_amount_check" CHECK (
        ("kind" = 'PREPAYMENT' AND "amountKopecks" = 50000)
        OR ("kind" = 'BALANCE' AND "amountKopecks" BETWEEN 100 AND 70000000)
    )
);

CREATE TABLE "PaymentAttempt" (
    "id" UUID NOT NULL,
    "linkId" INTEGER NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "shopId" TEXT NOT NULL,
    "amountKopecks" INTEGER NOT NULL,
    "status" "PaymentAttemptStatus" NOT NULL DEFAULT 'CREATING',
    "requestBody" JSONB,
    "yooKassaId" TEXT,
    "confirmationUrl" TEXT,
    "nextCheckAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PaymentAttempt_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "OrderPaymentLink"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OrderPaymentLink_token_key" ON "OrderPaymentLink"("token");
CREATE UNIQUE INDEX "OrderPaymentLink_bsOrderId_kind_key" ON "OrderPaymentLink"("bsOrderId", "kind");
CREATE UNIQUE INDEX "PaymentAttempt_yooKassaId_key" ON "PaymentAttempt"("yooKassaId");
CREATE UNIQUE INDEX "PaymentAttempt_linkId_attemptNumber_key" ON "PaymentAttempt"("linkId", "attemptNumber");
CREATE INDEX "PaymentAttempt_status_nextCheckAt_idx" ON "PaymentAttempt"("status", "nextCheckAt");
