CREATE TABLE "BluesalesArchiveCursor" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "orderDate" TIMESTAMP(3) NOT NULL,
    "orderId" INTEGER NOT NULL,
    CONSTRAINT "BluesalesArchiveCursor_pkey" PRIMARY KEY ("id")
);
