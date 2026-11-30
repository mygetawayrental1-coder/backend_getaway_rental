CREATE TABLE "AdminActionAudit" (
 "id" TEXT NOT NULL,
 "adminId" TEXT NOT NULL,
 "action" TEXT NOT NULL,
 "targetId" TEXT NOT NULL,
 "details" JSONB NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "AdminActionAudit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AdminActionAudit_targetId_createdAt_idx" ON "AdminActionAudit"("targetId","createdAt");
CREATE INDEX "AdminActionAudit_createdAt_idx" ON "AdminActionAudit"("createdAt");
ALTER TABLE "Booking" ADD COLUMN "guestRequestId" TEXT;
CREATE UNIQUE INDEX "Booking_guestRequestId_key" ON "Booking"("guestRequestId");
