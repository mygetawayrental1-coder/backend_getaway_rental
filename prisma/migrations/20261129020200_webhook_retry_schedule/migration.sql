ALTER TABLE "PayPalWebhookEvent" ADD COLUMN "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "PayPalWebhookEvent_mode_processedAt_nextAttemptAt_idx" ON "PayPalWebhookEvent"("mode", "processedAt", "nextAttemptAt");
