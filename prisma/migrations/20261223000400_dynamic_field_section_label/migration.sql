-- Preserve the admin-typed listing-form section title (case included),
-- e.g. section "wifi_tv" shown as "Wi-Fi & TV". Nullable/additive:
-- existing rows keep NULL and clients derive the title from "section".
ALTER TABLE "DynamicField" ADD COLUMN IF NOT EXISTS "sectionLabel" TEXT;
