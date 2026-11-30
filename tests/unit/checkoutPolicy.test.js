const { quoteMinor, checkOrder, approvalUrl, requestId } = require('../../src/services/checkoutPolicy');
describe('real checkout policy', () => {
  test('locked price is integer cents with valid coupon', () => {
    expect(quoteMinor({ price: 99, specialPrice: 89 }, { discountType: 'PERCENT', discountValue: 10 })).toBe(8010);
    expect(quoteMinor({ price: 99, specialPrice: 100 }, null)).toBe(9900);
    expect(quoteMinor({ price: 99 }, { discountType: 'FIXED', discountValue: 100 })).toBe(0);
  });
  test('invalid amounts and coupons reject', () => {
    expect(() => quoteMinor({ price: -1 })).toThrow();
    expect(() => quoteMinor({ price: 1 }, { discountType: 'PERCENT', discountValue: 101 })).toThrow();
  });
  test('idempotency keys stable and scoped', () => {
    expect(requestId('order','x')).toBe(requestId('order','x'));
    expect(requestId('order','x')).not.toBe(requestId('capture','x'));
    expect(requestId('order','x')).toHaveLength(38);
  });
  const sub = { id: 'sub' }, payment = { paypalOrderId: 'order', amount: 10, currency: 'USD' };
  const order = () => ({ id: 'order', intent: 'CAPTURE', status: 'COMPLETED', purchase_units: [{ custom_id: 'sub', amount: { value: '10.00', currency_code: 'USD' }, payments: { captures: [{ id: 'capture', status: 'COMPLETED', amount: { value: '10.00', currency_code: 'USD' } }] } }] });
  test('verified capture', () => expect(checkOrder(order(),sub,payment).capture.status).toBe('COMPLETED'));
  test.each(['wrong order','wrong subscription','wrong amount','wrong currency','multiple captures'])('%s rejected', kind => {
    const o = order(), u = o.purchase_units[0];
    if (kind === 'wrong order') o.id = 'another';
    if (kind === 'wrong subscription') u.custom_id = 'another';
    if (kind === 'wrong amount') u.payments.captures[0].amount.value = '9.99';
    if (kind === 'wrong currency') u.payments.captures[0].amount.currency_code = 'EUR';
    if (kind === 'multiple captures') u.payments.captures.push(u.payments.captures[0]);
    expect(() => checkOrder(o,sub,payment)).toThrow();
  });
  test('strict approval URL', () => {
    expect(approvalUrl({links:[{rel:'approve',href:'https://fakepaypal.com'}]})).toBeUndefined();
    expect(approvalUrl({links:[{rel:'approve',href:'https://www.sandbox.paypal.com/checkoutnow'}]})).toBeDefined();
  });
});
