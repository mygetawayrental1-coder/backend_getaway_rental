# Section 4 — Owner experience acceptance
The listing allowance shown on the pricing page and owner dashboard comes from the server's maxProperties, not a hard-coded pricing tier or legacy marketing bullet.
 
## Release checks
- Run the backend workflow including owner history, payment, entitlement and public pricing regressions.
- Run website TypeScript, billing-contract, production build and public responsive smoke checks.
- Public browser checks use an isolated signed-out test environment. They do not prove Clerk sign-in or owner-specific responsive behavior.
- Before activating new billing/entitlement flags, verify the live active pricing catalog and compare each plan's configured maxProperties and feature limits with the admin configuration. Do not seed or change the production plan table for verification.
- With a test owner account, verify current subscription, listing usage, upgrade and downgrade preview, renewal, cancellation, private billing history and help on each dashboard page.
- Never use production credentials in public CI or treat a build as evidence of a completed payment.
