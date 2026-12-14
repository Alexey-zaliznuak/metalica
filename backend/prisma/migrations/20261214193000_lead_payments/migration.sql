ALTER TYPE "OrderPaymentKind" ADD VALUE 'FULL';

ALTER TABLE "Lead"
    ADD COLUMN "payments" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "paymentsSyncAt" TIMESTAMP(3);
CREATE INDEX "Lead_paymentsSyncAt_idx" ON "Lead"("paymentsSyncAt");

ALTER TABLE "OrderPaymentLink"
    DROP CONSTRAINT "OrderPaymentLink_amount_check",
    ALTER COLUMN "bsOrderId" DROP NOT NULL,
    ALTER COLUMN "bsOrderNumber" DROP NOT NULL,
    ADD COLUMN "bsCustomerId" INTEGER,
    ADD CONSTRAINT "OrderPaymentLink_amount_check" CHECK ("amountKopecks" BETWEEN 100 AND 70000000),
    ADD CONSTRAINT "OrderPaymentLink_reference_check" CHECK (
        ("bsCustomerId" IS NULL AND "bsOrderId" IS NOT NULL AND "bsOrderNumber" IS NOT NULL)
        OR ("bsCustomerId" IS NOT NULL AND "bsOrderId" IS NULL AND "bsOrderNumber" IS NULL)
    ),
    ADD CONSTRAINT "OrderPaymentLink_bsCustomerId_fkey" FOREIGN KEY ("bsCustomerId")
        REFERENCES "Lead"("bsCustomerId") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "OrderPaymentLink_bsCustomerId_kind_amountKopecks_key"
    ON "OrderPaymentLink"("bsCustomerId", "kind", "amountKopecks");

ALTER TABLE "PaymentAttempt"
    ADD COLUMN "invoiceId" TEXT,
    ADD COLUMN "expiresAt" TIMESTAMP(3),
    ADD COLUMN "paidAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "PaymentAttempt_invoiceId_key" ON "PaymentAttempt"("invoiceId");
