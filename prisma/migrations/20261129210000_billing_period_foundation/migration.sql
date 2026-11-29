ALTER TABLE "UserSubscription" ADD COLUMN "billingModel" TEXT, ADD COLUMN "billingInterval" TEXT, ADD COLUMN "billingPaidMinor" INTEGER;
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_billing_terms_valid" CHECK (
  ("billingModel" IS NULL AND "billingInterval" IS NULL AND "billingPaidMinor" IS NULL)
  OR ("billingModel" IS NOT NULL AND "billingModel" = 'PREPAID' AND "billingInterval" IS NOT NULL AND "billingInterval" IN ('MONTH','YEAR') AND "billingPaidMinor" IS NOT NULL AND "billingPaidMinor" >= 0 AND "endDate" > "startDate" AND "autoRenew" = false)
);
