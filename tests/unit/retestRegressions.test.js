const { validateValues } = require('../../src/services/listingFields.service');
const { displayedPrice } = require('../../src/utils/helpers');

describe('retest regressions 2026-12-23', () => {
  test('sort price equals displayed discounted price', () => {
    expect(displayedPrice({ nightlyRate: 380, discountPercent: 10 })).toBe(342);
    expect(displayedPrice({ nightlyRate: 682, discountPercent: 20 })).toBe(545.6);
    expect(displayedPrice({ nightlyRate: 550 })).toBe(550);
    // ascending order must put 342 before 380, descending 550 before 545.6
    const rows = [{ nightlyRate: 380 }, { nightlyRate: 380, discountPercent: 10 }];
    expect(rows.sort((a, b) => displayedPrice(a) - displayedPrice(b))[0].discountPercent).toBe(10);
  });
  test('negative housekeeping/pricing fee rejected, zero allowed', () => {
    const defs = [{ name: 'housekeeping_fee', label: 'Housekeeping fee', type: 'number', section: 'pricing', isActive: true }];
    expect(() => validateValues(defs, { housekeeping_fee: -61 }, null)).toThrow(/cannot be negative/);
    expect(validateValues(defs, { housekeeping_fee: 0 }, null).housekeeping_fee).toBe(0);
    expect(validateValues(defs, { housekeeping_fee: '25' }, null).housekeeping_fee).toBe(25);
  });
});
