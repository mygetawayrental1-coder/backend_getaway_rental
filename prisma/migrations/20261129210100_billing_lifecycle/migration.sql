ALTER TABLE "UserSubscription" ADD COLUMN "billingIntent" TEXT, ADD COLUMN "billingReplacesId" TEXT, ADD COLUMN "billingCreditMinor" INTEGER, ADD COLUMN "billingCancelAt" TIMESTAMP(3), ADD COLUMN "billingNextPlanId" TEXT, ADD COLUMN "billingEndedReason" TEXT;
CREATE INDEX "UserSubscription_billingModel_status_endDate_idx" ON "UserSubscription"("billingModel","status","endDate");
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_billing_intent_valid" CHECK (
("billingIntent" IS NULL AND "billingReplacesId" IS NULL AND "billingCreditMinor" IS NULL)
OR ("billingIntent" IS NOT NULL AND "billingIntent" IN ('PURCHASE','REPLACE','RENEW') AND "billingCreditMinor" IS NOT NULL AND "billingCreditMinor" >= 0 AND (("billingIntent" = 'REPLACE' AND "billingReplacesId" IS NOT NULL) OR ("billingIntent" IN ('PURCHASE','RENEW') AND "billingReplacesId" IS NULL)))
);
