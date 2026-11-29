# Section 1 — Subscription & billing (draft, not release-ready)

## Existing behavior and compatibility
Orders API currently grants a lifetime date. Preserve all existing records and pending checkout contracts; no retroactive expiry or inferred recurring consent. This PR is deliberately a foundation only and does not change checkout activation, subscription cancellation, or public entitlements. No production deployment.

## Proposed billing policy (requires business approval before enabling)
- New one-time purchases are prepaid calendar periods, beginning on verified activation. Calendar months/years in UTC with month-end clamping. Do not advertise auto-renewal on one-time orders.
- Recurring billing must be opt-in via a separate PayPal Subscriptions agreement, with provider subscription/plan identifiers, verified renewal events, unique provider transaction ledger entries, and cancellation/suspension reconciliation. Never infer consent from a prior Orders capture.
- Proposed paid upgrade: verified payment for a new term, credit limited to unused actual prepaid amount; no inferred credit on historic or manual plans. Entitlement comparison is required, not price ranking.
- Proposed downgrade at paid period end, with explicit listing/photo/calendar selection and no irreversible deletion. Cancellation at paid period end by default, separate explicit immediate cancellation policy. Preserve guest obligations.
- Monthly/yearly switches, refunds, chargebacks, failed renewal grace and legacy transition terms need an approved policy.

## Implemented here
Nullable billing terms + additive migration; period and exact minor-unit credit calculations; authenticated read-only preview with available=false; regression tests. Existing payment execution remains unchanged. CI targets this feature branch.

## Outstanding before Section 1 can be marked complete
Wire verified initial and renewal payment activation to terms; implement lifecycle commands and audit records under existing per-user lock; distinguish current subscription from pending purchase; recurring provider integration and consent; renewal/expiry worker, notices, failed-payment grace; cancellation and upgrade/downgrade transitions; entitlement reconciliation (Section 2 dependency); website and mobile API contract review. Test actual Sandbox recurring agreements and payment events, including out-of-order and duplicate deliveries, migration and rollback. No automatic renewal or customer-facing lifecycle action should be released before those gates.

## Acceptance checks
- Month-end, leap year, timezone, expiry equality, zero/discounted price, cents rounding.
- Existing lifetime/custom/manual plans unchanged.
- Preview is authenticated and cannot mutate or charge.
- A failed new payment never removes current access.
- No provider call from read-only quote.
