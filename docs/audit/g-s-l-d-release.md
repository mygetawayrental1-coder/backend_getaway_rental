# Approved audit workstreams — release acceptance

The owner subscription platform intentionally has no guest dashboard or guest payment gateway. Owners collect guest payments offline. S04 and S05 remain manual acceptance reminders, not defects. Do not change future R/F/M/A/X business rules without approval.

## Pull request dependencies
- Backend: #7 (S03) → #8 (G03) → #9 (L01–L04) → #10 (D01–D03).
- Website: #7 (checkout/auth handoff) → #8 (G03) → #9 (archive).
- Admin: #4 (S03), #5 (archive), independent UI changes. Backend must precede matching UI deployment.
- Review and merge lower PRs first. Retarget each stacked PR to main after its predecessor merges. Use a merge commit, or explicitly rebase/reconcile when using squash. Re-run CI on the final main head before deploying.
- No production data reset, no deletion of payments, and no production configuration change in these PRs.

## Before releasing
1. Confirm fresh database and persistent upload backup; test a restored copy.
2. Confirm the approved CORS origins: mygetawayrental.com and www.mygetawayrental.com, the configured admin origin, and only the additional trusted browser origins in CORS_ALLOWED_ORIGINS (comma-separated exact scheme/host/port). Native clients and SSR without an Origin still require authentication on private endpoints. Do not set a wildcard. Verify each actual mobile build, including webviews if used.
3. Confirm Railway proxy/IP behavior and single-instance rate budgets (general 2000 per IP/15m, high-volume public reads 6000/15m, public forms 40/15m, additional route-specific limits). Tune on measured traffic, not by disabling controls. Multi-instance enforcement requires a shared store.
4. Existing public media remains intentionally readable; never upload private documents to a public media endpoint. New uploads are placed in account-scoped directories. Before deploying the new namespace, inspect the existing uploads volume for a pre-existing accounts/ directory (legacy callers could choose folder names); do not authorize owner physical deletion in a colliding legacy namespace until ownership is resolved. Legacy untracked files cannot be physically deleted by ordinary users; removing a listing photo reference remains supported. Admin cleanup should preserve referenced/historical assets.
5. Test roles with separate accounts (guest, active host, expired/cancelled host, unrelated owner, admin). Verify private routes reject missing/invalid credentials and unauthorized record IDs. Confirm only prior hosts access limited owner pages; existing data remains, new publication/acceptance is blocked.
6. Test archive with confirmed/ongoing stays, after completion/cancellation, concurrent booking actions, archive visibility and historical booking/payment rows. Check actual image uploads, invalid/oversized/mismatched images, profile photos, legitimate removal and cross-owner physical deletion denial.
7. Test public listing search across pages, configured destination/category ranking, explicit price sort, capacity/date filters and public response fields. Confirm no private calendar URL, owner contact data, private booking IDs or review account details in public property responses.
8. Complete actual PayPal Sandbox purchase/renewal/cancellation/refund/recovery, plan allowances, Clerk OTP layout and mobile acceptance before production use.

## Security scope
This pass inventories mounted route families, hardens public data and access boundaries, and adds automated regression coverage. It does not certify every business operation or guarantee zero vulnerabilities. Calendar transport/reconciliation, financial ledger lifecycle, account deletion/administration, dependency audit and broader operational controls remain separate review workstreams. Any confirmed API authorization bypass discovered in further review must be fixed before release.
