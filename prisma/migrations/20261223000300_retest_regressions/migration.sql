-- Retest regressions 2026-12-23 (test env): sort by displayed discounted price,
-- repair future bookings wrongly ONGOING/COMPLETED, clamp negative pricing fees.
-- Drop trigger first: Postgres refuses to alter the type of a column named
-- in a trigger's UPDATE OF list ("cannot alter type of a column used in a
-- trigger definition"). Recreated below.
DROP TRIGGER IF EXISTS "Property_displayPrice_sync" ON "Property";
ALTER TABLE "Property" ALTER COLUMN "displayPrice" TYPE DOUBLE PRECISION;

CREATE OR REPLACE FUNCTION "property_display_price_sync"() RETURNS trigger AS $$
DECLARE base DOUBLE PRECISION;
BEGIN
  base := CASE WHEN NEW."nightlyRate" > 0 THEN NEW."nightlyRate" ELSE NEW."minRate" END;
  NEW."displayPrice" := ROUND((base * (1 - LEAST(100, GREATEST(0, COALESCE(NEW."discountPercent",0))) / 100.0))::numeric, 2)::double precision;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "Property_displayPrice_sync" ON "Property";
CREATE TRIGGER "Property_displayPrice_sync"
  BEFORE INSERT OR UPDATE OF "minRate", "nightlyRate", "discountPercent", "displayPrice" ON "Property"
  FOR EACH ROW EXECUTE FUNCTION "property_display_price_sync"();
-- Backfill (trigger recomputes on update of displayPrice)
UPDATE "Property" SET "displayPrice" = 0;

-- Future stays cannot be ongoing/completed yet.
UPDATE "Booking" SET "status"='CONFIRMED', "checkedInAt"=NULL
 WHERE "status"='ONGOING' AND "checkin" > CURRENT_DATE;
UPDATE "Booking" SET "status"=CASE WHEN "checkin" > CURRENT_DATE THEN 'CONFIRMED' ELSE 'ONGOING' END,
       "completedAt"=NULL,
       "checkedInAt"=CASE WHEN "checkin" > CURRENT_DATE THEN NULL ELSE "checkedInAt" END
 WHERE "status"='COMPLETED' AND "checkout" > CURRENT_DATE;
