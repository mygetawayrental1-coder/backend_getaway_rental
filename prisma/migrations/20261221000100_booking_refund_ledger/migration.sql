-- Additive ledger; existing booking and payment records are unchanged.
CREATE TABLE "BookingRefund" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "amountMinor" INTEGER NOT NULL CHECK ("amountMinor" > 0),
  "method" TEXT NOT NULL,
  "reference" TEXT,
  "reason" TEXT NOT NULL,
  "refundedAt" TIMESTAMP(3) NOT NULL,
  "requestId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BookingRefund_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BookingRefund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "BookingPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BookingRefund_ownerId_requestId_key" ON "BookingRefund"("ownerId","requestId");
CREATE INDEX "BookingRefund_paymentId_idx" ON "BookingRefund"("paymentId");
