const { createHash } = require('node:crypto');

function error(status, message) { return Object.assign(new Error(message), { status }); }
function minor(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(\.\d{1,2})?$/.test(value))) throw error(400, 'Invalid amount.');
  const cents = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 2147483647) throw error(400, 'Invalid amount.');
  return cents;
}
function quoteMinor(plan, coupon) {
  const base = minor(plan.specialPrice > 0 && plan.specialPrice < plan.price ? plan.specialPrice : plan.price);
  if (!coupon) return base;
  if (coupon.discountType === 'PERCENT' && Number.isFinite(coupon.discountValue) && coupon.discountValue >= 0 && coupon.discountValue <= 100)
    return Math.round(base * (100 - coupon.discountValue) / 100);
  if (coupon.discountType === 'FIXED') return Math.max(0, base - minor(coupon.discountValue));
  throw error(400, 'Invalid coupon discount.');
}
function requestId(kind, id) { return createHash('sha256').update(kind + ':' + id).digest('hex').slice(0, 38); }
function approvalUrl(order) {
  const href = order.links?.find(x => ['approve','payer-action'].includes(x.rel))?.href;
  if (!href) return undefined;
  try {
    const u = new URL(href);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && ['www.paypal.com','paypal.com','www.sandbox.paypal.com','sandbox.paypal.com'].includes(u.hostname) ? href : undefined;
  } catch { return undefined; }
}
function checkOrder(order, sub, payment) {
  if (order.id !== payment.paypalOrderId || order.intent !== 'CAPTURE' || order.purchase_units?.length !== 1)
    throw error(409, 'Provider order identity requires review.');
  const unit = order.purchase_units[0];
  if (unit.custom_id !== sub.id || unit.amount?.currency_code !== payment.currency || minor(unit.amount.value) !== minor(payment.amount))
    throw error(409, 'Provider order amount or ownership requires review.');
  const captures = unit.payments?.captures || [];
  if (captures.length > 1) throw error(409, 'Multiple captures require review.');
  const capture = captures[0];
  if (capture && (!capture.id || capture.amount?.currency_code !== payment.currency || minor(capture.amount.value) !== minor(payment.amount)))
    throw error(409, 'Capture amount or currency requires review.');
  return { status: order.status, capture, approvalUrl: approvalUrl(order) };
}
function buildOrderPayload(sub, urls) {
  return { intent: 'CAPTURE', purchase_units: [{ custom_id: sub.id,
    description: ('MyGetawayRental — ' + (sub.checkoutPlanSnapshot?.name || sub.plan.name)).slice(0, 120),
    amount: { currency_code: sub.checkoutCurrency, value: (sub.checkoutAmountMinor / 100).toFixed(2) } }],
    application_context: { brand_name: 'MyGetawayRental', user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING', ...urls } };
}
module.exports = { error, minor, quoteMinor, requestId, approvalUrl, checkOrder, buildOrderPayload };
