# Operations runbook

## Clerk CAPTCHA / bot protection

Clerk bot protection (CAPTCHA) is configured in the Clerk Dashboard, not in
this codebase. Do not add CAPTCHA keys or toggles to backend env files for it.

| Environment | Clerk instance | Bot protection / CAPTCHA |
| --- | --- | --- |
| Production | Live instance (`pk_live_…` / `sk_live_…`) | **ON** |
| Test / QA / staging | Test instance (`pk_test_…` / `sk_test_…`) | **OFF** |

Rules:

1. **Production: CAPTCHA ON.** In Clerk Dashboard → the production (live)
   instance → bot protection / CAPTCHA settings, keep it enabled for sign-up
   and sign-in. This protects real accounts from credential stuffing and
   automated sign-ups.
2. **Test/QA: CAPTCHA OFF.** In the Clerk **test** instance only, turn bot
   protection off so automated QA and manual testers are not blocked by
   CAPTCHA challenges that cannot be solved by test tooling.
3. **Test accounts:** use Clerk test-mode email addresses containing
   `+clerk_test` (for example `name+clerk_test@example.com`) in the test
   instance. Clerk treats these as test accounts and accepts the fixed test
   verification code documented by Clerk for test mode. Never create
   `+clerk_test` accounts in the live instance, and never use the test
   verification code in production.
4. Before promoting a build, verify which Clerk instance the deployed
   `CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY` belong to (`pk_live_` vs
   `pk_test_`). A production deploy pointing at the test instance (CAPTCHA
   off) or a QA deploy pointing at live (CAPTCHA on, real users) are both
   release blockers.
5. The in-app SVG captcha used by guest/owner forms (`/captcha`) is separate
   from Clerk bot protection and stays enabled in all environments.

## V21 subscription feature flags

Exact env names (do not rename):

- `V21_PREPAID_BILLING_ENABLED` — default **true** when unset. Dated prepaid
  terms, expiry, renewal, cancel-at-period-end. Setting `false` returns new
  purchases to legacy undated terms and logs a startup warning.
- `V21_ENTITLEMENTS_ENABLED` — default **true** when unset. Plan feature
  projection (photos/links/featured). Publish/listing limits are enforced
  even if this is set to `false`.
- `V21_RECURRING_BILLING_ENABLED` — default **false**. Automatic PayPal
  recurring charging; enable only with `PAYPAL_RECURRING_PLAN_MAP` configured
  and sandbox recurring purchase/renewal/failure tests passed.

Check `GET /health` after every deploy: it reports the effective flag values
and any warnings. A warning in production means an operator explicitly
disabled prepaid billing or entitlements — confirm that was intentional.

## Subscription operations notes

- Manual/admin-assigned plans are dated (`billingModel=MANUAL`) and expire.
  Assign with `durationDays` or `endDate`; defaults are Monthly 30 days /
  Yearly 365 days. Lifetime (9999) requires explicit `confirmLifetime:true`.
- Paid and manual subscriptions are managed via
  `POST /subscriptions/admin/users/:userId/subscriptions/manage`
  (`cancel_period_end`, `cancel_immediate`, `expire`, `set_end_date`) with a
  reason and `confirm:true`; every action is audit-logged.
- Deactivating a plan grandfathers existing subscribers until their period
  end; the API response reports the affected active-subscriber count.
- A failed payment never activates a plan. A failed renewal keeps the current
  paid term until its paid end date and surfaces as `payment_failed` in
  billing overview / my-subscription / admin overview.
