// V21 feature flags. Env names are unchanged for deployment compatibility.
// Safe defaults: prepaid billing + entitlements/limits are ON unless an
// operator explicitly sets them to "false". Recurring (automatic charging)
// stays OFF unless explicitly enabled and PayPal is configured.
function flag(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultValue;
  return String(raw).trim().toLowerCase() === 'true';
}
const prepaidEnabled = () => flag('V21_PREPAID_BILLING_ENABLED', true);
const entitlementsEnabled = () => flag('V21_ENTITLEMENTS_ENABLED', true);
const recurringEnabled = () => flag('V21_RECURRING_BILLING_ENABLED', false);
function featureFlags() {
  const prepaid = prepaidEnabled();
  const entitlements = entitlementsEnabled();
  const recurring = recurringEnabled();
  const warnings = [];
  if (!prepaid) warnings.push('V21_PREPAID_BILLING_ENABLED=false: new purchases use legacy undated terms; expiry/renewal controls are disabled.');
  if (!entitlements) warnings.push('V21_ENTITLEMENTS_ENABLED=false: feature projection is disabled; publish/listing limits are still enforced.');
  if (recurring && !prepaid) warnings.push('V21_RECURRING_BILLING_ENABLED=true but prepaid billing is disabled: recurring billing will not run.');
  return {
    V21_PREPAID_BILLING_ENABLED: prepaid,
    V21_ENTITLEMENTS_ENABLED: entitlements,
    V21_RECURRING_BILLING_ENABLED: recurring,
    prepaidBilling: prepaid,
    entitlements,
    recurringBilling: recurring && prepaid,
    warnings,
  };
}
function logFeatureFlagWarnings(logger = console) {
  const flags = featureFlags();
  for (const warning of flags.warnings) logger.warn(`[feature-flags] WARNING: ${warning}`);
  return flags;
}
module.exports = { flag, prepaidEnabled, entitlementsEnabled, recurringEnabled, featureFlags, logFeatureFlagWarnings };
