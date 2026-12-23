ALTER TABLE "Property" ADD COLUMN "ownerPublicationPaused" BOOLEAN NOT NULL DEFAULT false;
CREATE OR REPLACE FUNCTION mgr_reconcile_listing_slots(uid TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE slots INTEGER;
BEGIN
  SELECT CASE WHEN u."isActive" = false THEN 0 WHEN u.role = 'ADMIN' THEN 2147483647 ELSE
    COALESCE((SELECT GREATEST(p."maxProperties",0) FROM "UserSubscription" s JOIN "SubscriptionPlan" p ON p.id=s."planId"
      WHERE s."userId"=uid AND s.status='ACTIVE' AND (s."billingModel" IS NULL OR s."endDate">CURRENT_TIMESTAMP)
      ORDER BY s."createdAt" DESC,s.id LIMIT 1),0) END INTO slots FROM "User" u WHERE u.id=uid;
  WITH ranked AS (
    SELECT id,row_number() OVER(ORDER BY "listingPriority" DESC,"createdAt" ASC,id ASC) rn
    FROM "Property" WHERE "ownerId"=uid AND status='Active' AND NOT "ownerPublicationPaused"
  ), desired AS (
    SELECT p.id,(p.status='Active' AND NOT p."ownerPublicationPaused" AND COALESCE(r.rn,0)>COALESCE(slots,0)) paused
    FROM "Property" p LEFT JOIN ranked r ON r.id=p.id WHERE p."ownerId"=uid
  )
  UPDATE "Property" p SET "listingPausedByPlan"=d.paused FROM desired d
    WHERE p.id=d.id AND p."listingPausedByPlan" IS DISTINCT FROM d.paused;
END $$;
DROP TRIGGER mgr_listing_slots_property ON "Property";
CREATE TRIGGER mgr_listing_slots_property AFTER INSERT OR DELETE OR UPDATE OF status,"ownerId","listingPriority","ownerPublicationPaused" ON "Property"
FOR EACH ROW EXECUTE FUNCTION mgr_listing_slots_property();
