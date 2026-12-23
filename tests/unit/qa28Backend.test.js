const { resolveAssignEnd, requireReason } = require('../../src/services/adminSubscription.service');
const { featureFlags } = require('../../src/services/featureFlags.service');
const { validatePlan } = require('../../src/services/adminPlanValidation.service');
const billing = require('../../src/services/billingPeriod.service');
const { publicProperty } = require('../../src/services/publicProperty.service');

const now = new Date('2026-12-23T00:00:00Z');
describe('QA28 admin assign end dates', () => {
  test('defaults Monthly 30d and Yearly 365d, never 9999', () => {
    expect(resolveAssignEnd({ plan: { duration: 'Monthly' } }, now).endDate.toISOString()).toBe('2027-01-22T00:00:00.000Z');
    expect(resolveAssignEnd({ plan: { duration: 'Yearly' } }, now).endDate.toISOString()).toBe('2027-12-23T00:00:00.000Z');
  });
  test('custom requires explicit duration or end date', () => {
    expect(() => resolveAssignEnd({ plan: { duration: 'Custom' } }, now)).toThrow(/require durationDays or endDate/);
    expect(resolveAssignEnd({ plan: { duration: 'Custom' }, durationDays: 90 }, now).durationDays).toBe(90);
  });
  test('9999 only with explicit endDate + confirmLifetime', () => {
    expect(() => resolveAssignEnd({ plan: { duration: 'Monthly' }, endDate: '9999-12-31' }, now)).toThrow(/confirmLifetime/);
    expect(resolveAssignEnd({ plan: { duration: 'Monthly' }, endDate: '9999-12-31', confirmLifetime: true }, now).endDate.getUTCFullYear()).toBe(9999);
  });
  test('reason is required', () => {
    expect(() => requireReason('')).toThrow();
    expect(() => requireReason(undefined)).toThrow();
    expect(requireReason('  goodwill  ')).toBe('goodwill');
  });
});

describe('QA28 flags and catalog validation', () => {
  const keys = ['V21_PREPAID_BILLING_ENABLED', 'V21_ENTITLEMENTS_ENABLED', 'V21_RECURRING_BILLING_ENABLED'];
  afterEach(() => keys.forEach(k => delete process.env[k]));
  test('safe defaults: prepaid+entitlements on, recurring off', () => {
    keys.forEach(k => delete process.env[k]);
    expect(featureFlags()).toMatchObject({ prepaidBilling: true, entitlements: true, recurringBilling: false, warnings: [] });
  });
  test('explicit disable warns', () => {
    process.env.V21_PREPAID_BILLING_ENABLED = 'false';
    expect(featureFlags().warnings.join(' ')).toMatch(/V21_PREPAID_BILLING_ENABLED=false/);
  });
  test('catalog price must be > 0; manual custom may be 0', () => {
    expect(() => validatePlan({ name: 'Free', price: 0, duration: 'Monthly', maxProperties: 1 })).toThrow(/greater than 0/);
    expect(() => validatePlan({ name: 'Custom', price: 0, duration: 'Custom', maxProperties: 1 }, null, { manualCustom: true })).not.toThrow();
  });
});

describe('QA28 renewal and display price', () => {
  test('same-plan prepaid renewal is available and extends from current end', () => {
    const start = new Date('2026-12-01T00:00:00Z');
    const sub = { status: 'ACTIVE', planId: 'gold', ...billing.newTerms({ duration: 'Monthly' }, 29900, start) };
    const plan = { id: 'gold', duration: 'Monthly', price: 299, status: 'Active' };
    expect(billing.previewChange(sub, plan, now)).toMatchObject({ kind: 'RENEWAL', available: true, action: 'RENEW', amountMinor: 29900 });
    expect(billing.executableQuote(sub, plan, now)).toMatchObject({ kind: 'RENEWAL', action: 'RENEW', extendsFrom: sub.endDate });
  });
  test('MANUAL terms are dated and expire via activeWhere', () => {
    const sub = { status: 'ACTIVE', billingModel: 'MANUAL', endDate: new Date('2026-12-22T00:00:00Z') };
    expect(billing.isCurrent(sub, now)).toBe(false);
    expect(billing.activeWhere(now).OR[1].billingModel.in).toContain('MANUAL');
  });
  test('displayPrice is minRate when set, else nightlyRate', () => {
    expect(publicProperty({ id: 'a', minRate: 80, nightlyRate: 120 }).displayPrice).toBe(80);
    expect(publicProperty({ id: 'b', minRate: 0, nightlyRate: 120 }).displayPrice).toBe(120);
  });
});
