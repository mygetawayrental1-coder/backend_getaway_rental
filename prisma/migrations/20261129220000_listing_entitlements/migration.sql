ALTER TABLE "Property" ADD COLUMN "listingPriority" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "listingPausedByPlan" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "Property_ownerId_status_listingPriority_idx" ON "Property"("ownerId","status","listingPriority");
-- Publication intent remains in status. Billing never overwrites moderation status or deletes data.
CREATE FUNCTION mgr_reconcile_listing_slots(uid TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE slots INTEGER;
BEGIN
  SELECT CASE WHEN u."isActive" = false THEN 0 WHEN u.role = 'ADMIN' THEN 2147483647 ELSE
    COALESCE((SELECT GREATEST(p."maxProperties",0) FROM "UserSubscription" s JOIN "SubscriptionPlan" p ON p.id=s."planId"
      WHERE s."userId"=uid AND s.status='ACTIVE' AND (s."billingModel" IS NULL OR s."endDate">CURRENT_TIMESTAMP)
      ORDER BY s."createdAt" DESC,s.id LIMIT 1),0) END INTO slots FROM "User" u WHERE u.id=uid;
  WITH ranked AS (
    SELECT id, row_number() OVER (ORDER BY "listingPriority" DESC,"createdAt" ASC,id ASC) AS rn
      FROM "Property" WHERE "ownerId"=uid AND status='Active'
  ), desired AS (
    SELECT p.id, (p.status='Active' AND COALESCE(r.rn,0)>COALESCE(slots,0)) AS paused
      FROM "Property" p LEFT JOIN ranked r ON r.id=p.id WHERE p."ownerId"=uid
  )
  UPDATE "Property" p SET "listingPausedByPlan"=d.paused FROM desired d
    WHERE p.id=d.id AND p."listingPausedByPlan" IS DISTINCT FROM d.paused;
END $$;
CREATE FUNCTION mgr_listing_slots_property() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN PERFORM mgr_reconcile_listing_slots(OLD."ownerId"); RETURN OLD; END IF;
  IF TG_OP='UPDATE' AND OLD."ownerId" IS DISTINCT FROM NEW."ownerId" THEN PERFORM mgr_reconcile_listing_slots(OLD."ownerId"); END IF;
  PERFORM mgr_reconcile_listing_slots(NEW."ownerId"); RETURN NEW;
END $$;
CREATE TRIGGER mgr_listing_slots_property AFTER INSERT OR DELETE OR UPDATE OF status,"ownerId","listingPriority" ON "Property"
FOR EACH ROW EXECUTE FUNCTION mgr_listing_slots_property();
CREATE FUNCTION mgr_listing_slots_subscription() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN PERFORM mgr_reconcile_listing_slots(OLD."userId"); RETURN OLD; END IF;
  IF TG_OP='UPDATE' AND OLD."userId" IS DISTINCT FROM NEW."userId" THEN PERFORM mgr_reconcile_listing_slots(OLD."userId"); END IF;
  PERFORM mgr_reconcile_listing_slots(NEW."userId"); RETURN NEW;
END $$;
CREATE TRIGGER mgr_listing_slots_subscription AFTER INSERT OR DELETE OR UPDATE OF status,"planId","endDate","billingModel","userId" ON "UserSubscription"
FOR EACH ROW EXECUTE FUNCTION mgr_listing_slots_subscription();
CREATE FUNCTION mgr_listing_slots_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE uid TEXT;
BEGIN
  FOR uid IN SELECT DISTINCT "userId" FROM "UserSubscription" WHERE "planId"=NEW.id AND status='ACTIVE' ORDER BY "userId" LOOP
    PERFORM mgr_reconcile_listing_slots(uid);
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER mgr_listing_slots_plan AFTER UPDATE OF "maxProperties" ON "SubscriptionPlan" FOR EACH ROW WHEN (OLD."maxProperties" IS DISTINCT FROM NEW."maxProperties") EXECUTE FUNCTION mgr_listing_slots_plan();
CREATE FUNCTION mgr_listing_slots_user() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM mgr_reconcile_listing_slots(NEW.id); RETURN NEW; END $$;
CREATE TRIGGER mgr_listing_slots_user AFTER UPDATE OF role,"isActive" ON "User" FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD."isActive" IS DISTINCT FROM NEW."isActive") EXECUTE FUNCTION mgr_listing_slots_user();
DO $$ DECLARE uid TEXT; BEGIN FOR uid IN SELECT DISTINCT "ownerId" FROM "Property" LOOP PERFORM mgr_reconcile_listing_slots(uid); END LOOP; END $$;
