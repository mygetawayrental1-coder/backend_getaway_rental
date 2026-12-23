const { resolveAssignEnd, requireReason, assertPlanEditAllowed } = require('../../src/services/adminSubscription.service');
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
  test('displayPrice is the discounted price shown on cards (retest bug 2)', () => {
    expect(publicProperty({ id: 'a', minRate: 80, nightlyRate: 380, discountPercent: 10 }).displayPrice).toBe(342);
    expect(publicProperty({ id: 'b', minRate: 0, nightlyRate: 120 }).displayPrice).toBe(120);
    expect(publicProperty({ id: 'c', minRate: 100, nightlyRate: 0, discountPercent: 20 }).displayPrice).toBe(80);
  });
});

describe('QA28 plan edit while subscribers use plan (Kabir 2026-12-23)', () => {
  test('increasing maxProperties with active subscribers allowed with confirm; decrease blocked even with confirm', () => {
    expect(() => assertPlanEditAllowed({ materialFields: ['maxProperties'], previous: { maxProperties: 1 }, next: { maxProperties: 5 }, activeSubscriberCount: 3 }))
      .toThrow(/confirmSubscriberImpact/);
    expect(assertPlanEditAllowed({ materialFields: ['maxProperties'], previous: { maxProperties: 1 }, next: { maxProperties: 5 }, activeSubscriberCount: 3, confirmSubscriberImpact: true }))
      .toMatchObject({ entitlementFields: ['maxProperties'], affectedCount: 3, decreases: [] });
    expect(() => assertPlanEditAllowed({ materialFields: ['maxProperties'], previous: { maxProperties: 5 }, next: { maxProperties: 1 }, activeSubscriberCount: 3, confirmSubscriberImpact: true }))
      .toThrow(/cannot be decreased/);
  });
  test('decreasing maxProperties allowed with no active subscribers', () => {
    expect(assertPlanEditAllowed({ materialFields: ['maxProperties'], previous: { maxProperties: 5 }, next: { maxProperties: 1 } }).decreases)
      .toEqual(['maxProperties']);
  });
  test('photo/calendar limit decreases and entitlement switch-off blocked with active subscribers; unlimited increase allowed', () => {
    expect(() => assertPlanEditAllowed({ materialFields: ['maxPhotos'], previous: { maxPhotos: 20 }, next: { maxPhotos: 10 }, activeSubscriberCount: 1, confirmSubscriberImpact: true }))
      .toThrow(/cannot be decreased/);
    expect(() => assertPlanEditAllowed({ materialFields: ['maxCalendarSyncs'], previous: { maxCalendarSyncs: null }, next: { maxCalendarSyncs: 3 }, activeSubscriberCount: 1, confirmSubscriberImpact: true }))
      .toThrow(/cannot be decreased/);
    expect(() => assertPlanEditAllowed({ materialFields: ['homepageFeaturedListing'], previous: { homepageFeaturedListing: true }, next: { homepageFeaturedListing: false }, activeSubscriberCount: 1, confirmSubscriberImpact: true }))
      .toThrow(/cannot be decreased/);
    expect(assertPlanEditAllowed({ materialFields: ['maxPhotos'], previous: { maxPhotos: 20 }, next: { maxPhotos: null }, activeSubscriberCount: 1, confirmSubscriberImpact: true }).decreases)
      .toEqual([]);
  });
  test('no subscribers: material edit needs no confirm', () => {
    expect(assertPlanEditAllowed({ materialFields: ['maxProperties', 'price'] }).priceFields).toEqual(['price']);
  });
  test('price/duration blocked with recurring agreements even with confirm; entitlement-only allowed', () => {
    expect(() => assertPlanEditAllowed({ materialFields: ['price'], activeSubscriberCount: 1, recurringCount: 1, confirmSubscriberImpact: true }))
      .toThrow(/recurring PayPal/);
    expect(() => assertPlanEditAllowed({ materialFields: ['duration'], recurringCount: 2, confirmSubscriberImpact: true }))
      .toThrow(/recurring PayPal/);
    expect(assertPlanEditAllowed({ materialFields: ['maxProperties'], previous: { maxProperties: 1 }, next: { maxProperties: 3 }, activeSubscriberCount: 1, recurringCount: 1, confirmSubscriberImpact: true }).entitlementFields)
      .toEqual(['maxProperties']);
  });
  test('pending checkout price edit allowed with confirm (saved amount honoured)', () => {
    expect(assertPlanEditAllowed({ materialFields: ['price'], pendingCount: 1, confirmSubscriberImpact: true }).priceFields).toEqual(['price']);
  });
});
