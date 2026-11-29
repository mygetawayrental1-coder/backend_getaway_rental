CREATE TABLE "RecurringAgreement" (
"id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
"planId" TEXT NOT NULL REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
"providerPlanId" TEXT NOT NULL, "providerId" TEXT UNIQUE, "mode" TEXT NOT NULL, "amountMinor" INTEGER NOT NULL CHECK ("amountMinor">0),
"interval" TEXT NOT NULL CHECK ("interval" IN ('MONTH','YEAR')), "status" TEXT NOT NULL DEFAULT 'CREATING',
"requestId" TEXT NOT NULL UNIQUE, "requestBody" JSONB NOT NULL, "consentAt" TIMESTAMP(3) NOT NULL,
"cancelRequestedAt" TIMESTAMP(3), "providerStatus" TEXT, "reviewReason" TEXT, "approvalUrl" TEXT,
"scanFrom" TIMESTAMP(3) NOT NULL, "nextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "RecurringAgreement_userId_status_idx" ON "RecurringAgreement"("userId","status");
CREATE INDEX "RecurringAgreement_mode_nextCheckAt_idx" ON "RecurringAgreement"("mode","nextCheckAt");
CREATE UNIQUE INDEX "RecurringAgreement_one_open_per_user" ON "RecurringAgreement"("userId") WHERE "status" NOT IN ('CANCELLED','EXPIRED');
CREATE TABLE "RecurringSale" (
"id" TEXT PRIMARY KEY, "agreementId" TEXT NOT NULL REFERENCES "RecurringAgreement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
"amountMinor" INTEGER NOT NULL CHECK ("amountMinor">=0), "status" TEXT NOT NULL, "paidAt" TIMESTAMP(3) NOT NULL,
"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "RecurringSale_agreementId_paidAt_idx" ON "RecurringSale"("agreementId","paidAt");
ALTER TABLE "UserSubscription" ADD COLUMN "recurringAgreementId" TEXT REFERENCES "RecurringAgreement"("id") ON DELETE RESTRICT ON UPDATE CASCADE, ADD COLUMN "recurringSaleId" TEXT UNIQUE;
ALTER TABLE "UserSubscription" DROP CONSTRAINT "UserSubscription_billing_terms_valid";
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_billing_terms_valid" CHECK (
("billingModel" IS NULL AND "billingInterval" IS NULL AND "billingPaidMinor" IS NULL AND "recurringAgreementId" IS NULL AND "recurringSaleId" IS NULL)
OR ("billingModel" IS NOT NULL AND "billingModel" IN ('PREPAID','RECURRING') AND "billingInterval" IS NOT NULL AND "billingInterval" IN ('MONTH','YEAR') AND "billingPaidMinor" IS NOT NULL AND "billingPaidMinor">=0 AND "endDate">"startDate" AND (("billingModel"='PREPAID' AND "autoRenew"=false AND "recurringAgreementId" IS NULL AND "recurringSaleId" IS NULL) OR ("billingModel"='RECURRING' AND "recurringAgreementId" IS NOT NULL AND "recurringSaleId" IS NOT NULL)))
);
