# Getaway Rental: 18-item remediation plan
Baseline: three main branches, 21 December 2026. Preserve prior production-readiness fixes and historical records. Develop and verify in review branches, then deploy backend before compatible frontend changes. No live payment, data migration, or production deployment is part of this draft.

| # | Scope | Implementation and acceptance |
|---|---|---|
| 1 | Checkout cancellation | Server verifies unpaid status before closing. Missing historical PayPal orders require merchant evidence; explicitly allowlisted sandbox fixtures can reset using existing test-only mechanism. UI must not loop on known unresolvable orders. Verify paid, abandoned, missing legacy, and concurrent capture cases. |
| 2 | Repeated activation | Clean completed callback navigation; replayed callback can dismiss presentation only, never grant access from local storage. Test fresh payment, refresh, back and forward, Pricing navbar, different user, refunded payment and recurring flow. |
| 3 | US county hierarchy | Add county/ county-equivalent catalog with stable Census codes and state mapping; preserve city IDs/slugs and published listings; support cross-county cities using associations or address-level county. Import authoritative states/DC and county dataset idempotently; dry-run mapping, nullable county initially; update admin location CRUD, location cascade, map address matching, public discovery, SEO, and Flutter clients using compatible API changes. |
| 4 | Friday/Saturday nights | Change every server/client quote computation and form helper; UTC date-only calculation, season precedence, no change to confirmed booking amounts. Compare Thurs–Mon, date boundaries, seasonal weekend, and booking request totals. |
| 5 | Contextual help | Reusable hover/tap/keyboard help control with concise actionable content; start with listing labels, extend across owner and admin screens. No meaningless help icons. |
| 6 | Refund ledger | Off-platform guest payment refunds are records, not payment-provider transfers. Add immutable refund transactions referencing original collection and owner booking, amount in minor units, recorded date, method, reference and reason. Transactionally enforce refund total <= collected, idempotency, authorization and audit. Include canceled bookings, net collected, partial/full refund status, totals and detailed history. |
| 7 | Payment setup | Individual method cards, add/edit/remove dialog, same stored method format and booking email behavior. Only guest-safe payment instructions; don't store or email card numbers, CVVs or login credentials. Verify all supported methods and persisted prior data. |
| 8 | Owner subscription | Explain cancellation timing, status, plan benefits and quota; payment history in plain language, manual/automatic renewal, branded PDF payment record (not a tax invoice), useful payment reference. Preserve real financial amounts and access conditions. |
| 9 | Dynamic fields | Reject unknown sections; use exact canonical section identifiers in admin preview and listing create/edit; protect required system controls, type validation, stable field identity, values retained when hidden/retired, order and helpful errors. Verify all sections and public detail. |
| 10 | Subscription plans | Clear KPI labels, practical help, refresh button, subscription-only audit log below plan table with readable actor/target names. Retain original audit metadata for investigation. |
| 11 | Custom pricing | Three-dot named actions, only available transitions, existing approval and delete controls; accessible positioning at desktop/mobile. |
| 12 | Subscription payments | Main table first; remove owner payouts UI (not historical data). Payment issue recovery/refunds/disputes/events in secondary sections. Provider refs on demand; owner names; preserve PayPal verification and admin evidence rules. |
| 13 | Shared record list template | Reuse RD list-page functional conventions with Getaway Rental styling: local search, clear filters, manage filters/columns, sorting, row count, both paginator controls, consistent empty/error/loading state, sticky accessible row actions and archive safeguards. Start coupons, then convert all relevant owner/admin lists. |
| 14 | Support | Compact searchable ticket list; separate conversation dialog/page with readable metadata, scrollable history, composer and status transitions. Preserve reply history and draft when returning to list. Verify owner and admin workflows. |
| 15 | All Users | Dedicated search by name/email with backend pagination plus role/status/plan filters; stale results must not overwrite new searches. |
| 16 | Blog | Shared table, readable publish state, broken-thumbnail fallback, search/filters, actions; preserve editor. |
| 17 | SEO management | Local property search, loading/error/retry, list template and accessible edit. Preserve slug/canonical metadata and server validation. |
| 18 | Profile | Compact real profile and account/security details; no fabricated status, dates or names; recoverable loading errors and local initials fallback. Verify auth source and account changes. |

## Release gates
1. Review backend and both frontends as a coordinated set; use draft PRs until verified.
2. Install locked dependencies and run builds, lint, backend unit and integration tests.
3. For county/refunds, verify backups, migration status, dry-run, rollback and representative existing records before applying additive migrations.
4. Sandbox E2E for all payment/checkout paths; no live transactions.
5. Cross-portal QA for the shared list template, small-screen accessibility, permission boundaries, and dynamic field create/edit.
6. Deploy coordinated backend then website/admin after acceptance; retest primary owner/admin journeys. Track item-level pass/fail separately from code presence.

## Current draft scope
Initial implementation covers changes in checkout presentation, weekday pricing, listing help, payment setup UI, subscription wording/benefits, dynamic-section validation, admin overview/audit and payment presentation, row actions, coupons search/filter/pagination, admin conversation modal, user search, blog/SEO usability and profile. The second draft batch adds an additive refund ledger migration, idempotent owner-scoped refund recording, net totals, and an owner refund dialog. Migration and integration tests have not been run. County hierarchy still needs additive data-model work; full list-template rollout and remaining UI acceptance are not done. No claim of production fix.

## County, listing form, payment receipts and record-list follow-up
- 2025 Census Gazetteer catalog: 50 states plus DC, 3,144 county equivalents; additive tables and nullable property association. Existing location IDs, SEO slugs and listing references remain unchanged. Cities can belong to multiple counties. Admin maps existing cities; unknown historical county assignments are not guessed.
- Owner create/edit county selection, admin county catalog, public state-page county filtering and county search API. Existing listings without a county remain visible under existing state/city search. Verify city associations and backfill only from verified addresses before claiming full county coverage. No mobile repository was available.
- Dynamic field validation, custom field retirement, exact section config, and interactive owner-form preview. Verify all sections and legacy values against the deployed application.
- Owner subscription plain-language benefits/limits/renewal and PDF receipts. Test with real sandbox payment records and refunds.
- Shared record list used by admin Coupons, Blog, county catalog, Custom Pricing, Property SEO, Subscription Plans and Subscription Payments, and owner Support and Inquiries. Other legacy tables and paginated screens still need conversion and UI QA; no claim of full template rollout.
- Isolated PGlite migration test passed: catalog counts, correct California county link, preservation of existing listing/image, and rollback on duplicate state. This was a representative schema, not the complete production migration chain. Payment receipt PDF extraction and offset checks, dynamic field validation checks, 12 website script tests, and source parsing passed. Full locked dependency builds, browser E2E and production migration remain release gates.
