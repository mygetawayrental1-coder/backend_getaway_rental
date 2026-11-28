-- Repair pre-existing schema drift without rewriting existing data.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "paymentInstructions" TEXT;
