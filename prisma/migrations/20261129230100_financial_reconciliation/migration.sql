ALTER TABLE "Payment" ADD COLUMN "retainedMinor" INTEGER CHECK ("retainedMinor" >= 0);
ALTER TABLE "RecurringSale" ADD COLUMN "retainedMinor" INTEGER CHECK ("retainedMinor" >= 0), ADD COLUMN "reviewedStatus" TEXT;
ALTER TABLE "PayPalWebhookEvent" ADD COLUMN "reviewTargets" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE TABLE "PaymentReconciliation" (
  "id" TEXT PRIMARY KEY, "target" TEXT NOT NULL, "userId" TEXT NOT NULL, "adminId" TEXT NOT NULL,
  "mode" TEXT NOT NULL, "providerReference" TEXT NOT NULL, "providerStatus" TEXT NOT NULL,
  "previousRetainedMinor" INTEGER NOT NULL CHECK ("previousRetainedMinor" >= 0),
  "retainedMinor" INTEGER NOT NULL CHECK ("retainedMinor" >= 0 AND "retainedMinor" <= "previousRetainedMinor"),
  "reason" TEXT NOT NULL, "note" TEXT NOT NULL, "eventIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "creditAdjustments" JSONB NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PaymentReconciliation_target_createdAt_idx" ON "PaymentReconciliation"("target","createdAt");
CREATE INDEX "PaymentReconciliation_userId_createdAt_idx" ON "PaymentReconciliation"("userId","createdAt");
