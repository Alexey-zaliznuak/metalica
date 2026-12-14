-- Leave earlier payments without a merchant number: their original request is immutable.
ALTER TABLE "OrderPaymentLink"
    ADD COLUMN "yooKassaOrderNumber" INTEGER,
    ADD CONSTRAINT "OrderPaymentLink_yooKassaOrderNumber_check"
        CHECK ("yooKassaOrderNumber" BETWEEN 10000000 AND 99999999);

CREATE UNIQUE INDEX "OrderPaymentLink_yooKassaOrderNumber_key"
    ON "OrderPaymentLink"("yooKassaOrderNumber");
