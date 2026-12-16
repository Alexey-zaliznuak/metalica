CREATE TABLE "OrderSketchSendCounter" (
    "orderId" INTEGER NOT NULL REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "sourceStatusId" INTEGER NOT NULL,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "sendingSince" TIMESTAMP(3),
    PRIMARY KEY ("orderId", "sourceStatusId")
);

CREATE TABLE "SketchSendTemplate" (
    "sourceStatusId" INTEGER PRIMARY KEY REFERENCES "BluesalesOrderStatus"("bsOrderStatusId") ON DELETE CASCADE ON UPDATE CASCADE,
    "messages" TEXT[],
    "targetStatusId" INTEGER
);
