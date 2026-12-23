-- QA-28 backend fixes (additive): display price, estimate snapshots,
-- custom-pricing review fields, MANUAL billing terms, renewal source link.

ALTER TABLE "Property" ADD COLUMN "displayPrice" INTEGER NOT NULL DEFAULT 0;
UPDATE "Property" SET "displayPrice" = CASE WHEN "minRate" > 0 THEN "minRate" ELSE "nightlyRate" END;
CREATE INDEX "Property_status_displayPrice_idx" ON "Property"("status", "displayPrice");

CREATE OR REPLACE FUNCTION "property_display_price_sync"() RETURNS trigger AS $$
BEGIN
  NEW."displayPrice" := CASE WHEN NEW."minRate" > 0 THEN NEW."minRate" ELSE NEW."nightlyRate" END;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "Property_displayPrice_sync" ON "Property";
CREATE TRIGGER "Property_displayPrice_sync"
  BEFORE INSERT OR UPDATE OF "minRate", "nightlyRate", "displayPrice" ON "Property"
  FOR EACH ROW EXECUTE FUNCTION "property_display_price_sync"();

ALTER TABLE "GuestRequest"
  ADD COLUMN "quotedNights" INTEGER,
  ADD COLUMN "quotedNightlyRate" DOUBLE PRECISION,
  ADD COLUMN "quotedSubtotal" DOUBLE PRECISION,
  ADD COLUMN "quotedServiceFee" DOUBLE PRECISION,
  ADD COLUMN "quotedDynamicFees" DOUBLE PRECISION,
  ADD COLUMN "quotedTotal" DOUBLE PRECISION,
  ADD COLUMN "estimateBreakdown" JSONB;

ALTER TABLE "Booking"
  ADD COLUMN "estimatedSubtotal" DOUBLE PRECISION,
  ADD COLUMN "estimatedServiceFee" DOUBLE PRECISION,
  ADD COLUMN "estimatedDynamicFees" DOUBLE PRECISION,
  ADD COLUMN "estimatedTotal" DOUBLE PRECISION,
  ADD COLUMN "estimateBreakdown" JSONB;

ALTER TABLE "OwnerRequest"
  ADD COLUMN "adminNotes" TEXT,
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "reviewedBy" TEXT;

-- Widen billing-terms check: MANUAL grants are dated terms with no payment.
ALTER TABLE "UserSubscription" DROP CONSTRAINT "UserSubscription_billing_terms_valid";
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_billing_terms_valid" CHECK (
  ("billingModel" IS NULL AND "billingInterval" IS NULL AND "billingPaidMinor" IS NULL)
  OR ("billingModel" IS NOT NULL AND "billingModel" IN ('PREPAID','RECURRING','MANUAL')
      AND "billingInterval" IS NOT NULL AND "billingInterval" IN ('MONTH','YEAR','CUSTOM')
      AND "billingPaidMinor" IS NOT NULL AND "billingPaidMinor" >= 0
      AND "endDate" > "startDate"
      AND (("billingModel" IN ('PREPAID','MANUAL') AND "autoRenew" = false AND "recurringAgreementId" IS NULL AND "recurringSaleId" IS NULL)
           OR ("billingModel" = 'RECURRING' AND "recurringAgreementId" IS NOT NULL AND "recurringSaleId" IS NOT NULL)))
);

-- Widen billing-intent check: a prepaid RENEW may link to the term it extends.
ALTER TABLE "UserSubscription" DROP CONSTRAINT "UserSubscription_billing_intent_valid";
ALTER TABLE "UserSubscription" ADD CONSTRAINT "UserSubscription_billing_intent_valid" CHECK (
  ("billingIntent" IS NULL AND "billingReplacesId" IS NULL AND "billingCreditMinor" IS NULL)
  OR ("billingIntent" IS NOT NULL AND "billingIntent" IN ('PURCHASE','REPLACE','RENEW')
      AND "billingCreditMinor" IS NOT NULL AND "billingCreditMinor" >= 0
      AND (("billingIntent" = 'REPLACE' AND "billingReplacesId" IS NOT NULL)
           OR ("billingIntent" IN ('PURCHASE','RENEW'))))
);
