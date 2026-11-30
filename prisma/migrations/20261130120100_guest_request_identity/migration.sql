ALTER TABLE "GuestRequest" ADD COLUMN "guestClerkId" TEXT;
CREATE INDEX "GuestRequest_guestClerkId_idx" ON "GuestRequest"("guestClerkId");
