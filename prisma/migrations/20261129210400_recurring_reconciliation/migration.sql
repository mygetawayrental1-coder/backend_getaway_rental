ALTER TABLE "RecurringAgreement" ADD COLUMN "providerTerminalAt" TIMESTAMP(3);
ALTER TABLE "PayPalWebhookEvent" ADD COLUMN "recurringSaleId" TEXT;
ALTER TABLE "UserSubscription" ADD COLUMN "billingReminderAt" TIMESTAMP(3);
