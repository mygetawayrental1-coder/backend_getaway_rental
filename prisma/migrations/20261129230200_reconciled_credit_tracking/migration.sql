ALTER TABLE "UserSubscription" ADD COLUMN "billingCreditLossMinor" INTEGER NOT NULL DEFAULT 0 CHECK ("billingCreditLossMinor" >= 0 AND "billingCreditLossMinor" <= COALESCE("billingCreditMinor",0));
ALTER TABLE "PaymentReconciliation" ADD COLUMN "creditLossMinor" INTEGER NOT NULL DEFAULT 0 CHECK ("creditLossMinor" >= 0);
