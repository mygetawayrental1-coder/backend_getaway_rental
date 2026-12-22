-- Verified-stay reviews: one review per booking + one-time email invite.
ALTER TABLE "Review" ADD COLUMN "bookingId" TEXT;
CREATE UNIQUE INDEX "Review_bookingId_key" ON "Review"("bookingId");
ALTER TABLE "Review" ADD CONSTRAINT "Review_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "ReviewInvite" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReviewInvite_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReviewInvite_bookingId_key" ON "ReviewInvite"("bookingId");
CREATE UNIQUE INDEX "ReviewInvite_tokenHash_key" ON "ReviewInvite"("tokenHash");
CREATE INDEX "ReviewInvite_expiresAt_idx" ON "ReviewInvite"("expiresAt");
ALTER TABLE "ReviewInvite" ADD CONSTRAINT "ReviewInvite_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
