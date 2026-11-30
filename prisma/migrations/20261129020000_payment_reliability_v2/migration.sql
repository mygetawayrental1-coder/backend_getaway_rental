-- Additive migration; never cancel or rewrite historical subscriptions.
ALTER TABLE "UserSubscription"
 ADD COLUMN "checkoutAmountMinor" INTEGER,
 ADD COLUMN "checkoutCurrency" TEXT,
 ADD COLUMN "checkoutMode" TEXT,
 ADD COLUMN "checkoutRequestId" TEXT,
 ADD COLUMN "checkoutRequestBody" JSONB,
 ADD COLUMN "checkoutStartedAt" TIMESTAMP(3),
 ADD COLUMN "checkoutCaptureStartedAt" TIMESTAMP(3),
 ADD COLUMN "checkoutPlanSnapshot" JSONB,
 ADD COLUMN "checkoutCouponReserved" BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN "checkoutReviewReason" TEXT,
 ADD COLUMN "checkoutNextCheckAt" TIMESTAMP(3),
 ADD COLUMN "checkoutAttempts" INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX "UserSubscription_checkoutRequestId_key" ON "UserSubscription"("checkoutRequestId");
CREATE INDEX "UserSubscription_status_checkoutNextCheckAt_idx" ON "UserSubscription"("status","checkoutNextCheckAt");
-- Stop migration if legacy duplicates exist. Inspect and reconcile manually; do not delete records.
CREATE UNIQUE INDEX "UserSubscription_one_active_per_user" ON "UserSubscription"("userId") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "UserSubscription_one_pending_per_user" ON "UserSubscription"("userId") WHERE "status" = 'PENDING';
CREATE TABLE "PayPalWebhookEvent" (
 "id" TEXT PRIMARY KEY, "mode" TEXT NOT NULL, "orderId" TEXT NOT NULL,
 "eventType" TEXT NOT NULL, "processedAt" TIMESTAMP(3),
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PayPalWebhookEvent_processedAt_createdAt_idx" ON "PayPalWebhookEvent"("processedAt","createdAt");
