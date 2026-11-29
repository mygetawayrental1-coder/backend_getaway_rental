# V2.1 Section 3 — Payment reliability acceptance and operation

## Release prerequisites
- Merge the matching Section 1 and 2 changes first; deploy additive migrations, backend, website and admin together in the test environment.
- Confirm PAYPAL_MODE=sandbox, matching merchant credentials and webhook ID. Keep PAYMENT_RECOVERY_ENABLED=true. Subscribe the same Sandbox webhook to CHECKOUT.ORDER.APPROVED, PAYMENT.CAPTURE.COMPLETED, PAYMENT.CAPTURE.PENDING, PAYMENT.CAPTURE.DENIED, PAYMENT.CAPTURE.REFUNDED, PAYMENT.CAPTURE.REVERSED, CUSTOMER.DISPUTE.CREATED, CUSTOMER.DISPUTE.UPDATED, CUSTOMER.DISPUTE.RESOLVED and the documented recurring subscription/sale events.
- Use the Sandbox merchant account for financial evidence. Never enable the historical test reset in live mode. Verify permissions for PayPal dispute and transaction reads before release.
- Authenticated browser testing needs a real isolated Clerk test application and test credentials; do not use production credentials or disable authentication.
- The native app repositories are not available in this GitHub connection. The existing HTTP order/verify response and mgwr://payment/success and mgwr://payment/cancel deep links have regression coverage, not native-device certification.

## Financial exceptions
- Provider-confirmed full refunds revoke only the refunded term and retain original financial records. The Section 2 publication rules handle listing visibility.
- Partial refunds preserve an already-activated term and reduce future upgrade credit by reconciled loss. An unactivated paid term cannot be granted manually; resolve the remaining funds in PayPal before closing it.
- Open disputes remain unresolved. Admin reconciliation requires PayPal's matching resolved dispute and explicit merchant evidence of the gross customer funds retained, excluding fees. A full reversal cancels the affected term. Existing bookings and unrelated paid terms are not deleted.
- A new refund event reopens review. Replayed events do not reapply a recorded adjustment. Refund-related credit loss follows the actual used-credit chain, never exceeds credit applied, invalidates affected unpaid quotes, and does not initiate a new charge.
- Recurring agreements with financial exceptions must stop renewing and reach verified terminal status before admin resolves a sale. Reconciliation does not issue refunds, accept disputes, or initiate money movement. Actual refunds and settlement actions are performed in the PayPal merchant portal by an authorized operator.
- Admin portal → Checkout recovery → Refund and dispute reconciliation: refresh, review the provider references, verify merchant settlement, enter the retained amount, record the evidence note and explicitly confirm. Audit records are append-only. Unmatched or open disputes remain in the provider event queue; do not bypass them.

## Manual acceptance
1. Purchase a plan, return from PayPal, repeatedly revisit pricing and use browser Back/Forward. No completed callback loop or new order.
2. Abandon an upgrade, reopen in another browser/device, cancel and select another plan. Old plan remains active until verified replacement.
3. Simulate provider timeout, repeated approval callbacks and activation failure. Inspect recovery events and confirm one capture and one active entitlement.
4. Confirm coupon amount and plan changes cannot change an already agreed price.
5. Issue a partial refund in Sandbox merchant portal, confirm financial review and resolve with retained amount. Verify original amount, audit entry, active access and adjusted upgrade credit.
6. Issue a full refund. Verify only the refunded paid term ends and affected listings are unpublished, confirmed bookings remain accessible.
7. Refund the source plan after approving an uncaptured upgrade; verify the quote is invalidated, the old checkout can be closed and new quote is shown. Verify a captured conflicting payment is reviewed, not silently activated.
8. Exercise Sandbox dispute cases: open, resolved merchant/buyer outcome, repeat notification and multiple linked transactions. Verify only verified transactions can be reconciled, unresolved cases stay visible, and no additional charge/refund is initiated.
9. Test recurring partial/full refunds and stopped renewal, repeat scans, eventual webhook recovery.
10. Verify non-admin access is denied to financial review endpoints. Verify admin cannot force a successful payment, change roles against unresolved checkout, or delete a financial record.
11. Test existing Android/iOS create-order/verify and return links when native source/device builds are available.

Release gate: CI unit/integration tests and builds are necessary but not equivalent to actual PayPal/Clerk/native-device acceptance. Do not enable billing or entitlement features until the combined release is accepted.
