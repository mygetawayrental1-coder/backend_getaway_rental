# V2 payment rollout — review before deployment

- Apply the additive migration on a copied staging database first. Check for duplicate ACTIVE/PENDING subscriptions per user; the partial unique indexes intentionally fail if duplicates exist. Reconcile duplicates with PayPal evidence before retrying; do not delete financial records.
- V2 stores price in integer cents, a plan summary, reservation state, mode and a durable order request payload. A reserved coupon increments usage immediately; safe cancellation or expiry of unstarted quotes releases it.
- Order creation is retried with the same PayPal request identity for at most five hours. Beyond this window an uncertain create requires manual investigation, never an automatic replacement order.
- Capture and cancellation share a database lock and a persistent capture-start marker. Never treat browser cancellation as provider cancellation; approved or uncertain captures must be reconciled first.
- Enable PAYMENT_RECOVERY_ENABLED only after schema migration; match PAYPAL_WEBHOOK_ID and PAYPAL credentials to PAYPAL_MODE.
- Existing plans retain their historical lifetime expiry semantics until product policy is approved. Existing pending transactions without a quote are not automatically recreated; inspect them with the admin queue.
- Refunds, chargebacks, disputed amounts and conflicting captured payments require a manual PayPal investigation. Do not grant entitlements or automatically charge/refund without an approved policy.
- Back up before migration. Roll back app versions only after stopping recovery jobs and checking unsettled payment records. Never roll back by deleting financial data.
- Sandbox E2E gates: sign-up redirect, discount/free activation, cancel/resume, multi-tab purchase, provider timeout, DB failure after capture, webhook before callback, restart, account switch, admin assignment conflict, dashboard with zero listings.
