# Getaway-Rental V2.1 cumulative release acceptance

This document records the proposed six-section scope implemented on cumulative branches. Sections 5 and 6 were reconstructed from conversation requirements; no separate original specification was available.

## Section 1 — subscription and billing
See 01-subscription-billing.md. Paid terms, verified purchase/renewal/cancellation, quote and credit behavior, recurring consent and provider reconciliation. No automatic opt-in.

## Section 2 — property entitlements
Server-derived plan allowances, publication intent, saved listing preservation, feature enforcement, expiry and existing reservation obligations.

## Section 3 — payment reliability
See 03-payment-reliability.md. Durable checkout, webhook retry, refund and dispute handling, financial exception review, mobile API compatibility.

## Section 4 — owner experience
See 04-owner-experience.md. Subscription navigation, usage, billing history and help on dashboard routes.

## Section 5 — administrator controls
Subscription plan CRUD/deactivation, strict numeric plan validation, overview of terms and reviews, owner usage, manual grant and revoke controls, audited plan and booking mutations. Plan prices and entitlements with active or pending commitments are protected: create a replacement plan rather than silently changing the contract. Paid subscriptions cannot be overwritten or revoked as manual grants. Financial exceptions remain in the existing reconciliation workflow. AdminActionAudit is append-only at the API layer, restricted to admins, paginated and no-store.

## Section 6 — guest experience
Property date picker, mobile calendar, guest count and stay length validation, duplicate request protection, private conflict data, transactional booking and iCal state, booking pagination and cancellation reasons, account-scoped guest request history and fee estimate calculation. Account-linked requests are carried into accepted bookings; anonymous/historical requests are not automatically claimed by new accounts. Existing booking amounts represent the stored reservation amount; displayed request quotes are estimates, not payments or promises of final fees. Legacy accepted requests without an explicit booking ID must be reconciled by an operator before releasing their historical calendar blocks.

## Release gates — all repositories
1. Review the cumulative draft pull requests against main. Require clean builds, TypeScript validation, backend tests with a disposable PostgreSQL database, migrations, admin tests, and public responsive browser checks.
2. Prepare a staging environment with a backup/clone of production data. Apply additive migrations only after examining migration drift and historical duplicate checkout/subscription records; never delete financial records to make migration succeed.
3. Verify production plan configuration using the live pricing catalog and admin configuration, not seed values. Verify actual flags, plan IDs, PayPal mappings, webhook setup, and supported payment policy. Do not enable flags or create live transactions for a smoke test.
4. Complete authenticated Clerk staging acceptance for owner, guest and admin roles, including account switches, a full guest request to booking to cancellation flow, plan upgrade/renewal/cancellation, audit access, email notification delivery and iCal sync.
5. Complete actual PayPal Sandbox authorization, capture, cancellation, recurring, refund and recovery acceptance; simulated provider tests cannot certify these external integrations. Native mobile device validation requires the mobile repositories/builds.
6. Deploy in coordinated order: additive migration + backend, then website and admin, then enable each approved feature flag only after acceptance. Use the existing release/rollback document. Never roll back by deleting recorded payments or audit records.

Public responsive CI uses a disposable test-only auth fixture and localhost API fixtures. The production build is separately checked without replacing auth. No actual production user identity is used in this test.
