const { getPayPalMode, isPayPalConfigured } = require('../config/paypal');
const { error } = require('./checkoutPolicy');

async function call(path, method = 'GET', body, requestId) {
  if (!isPayPalConfigured()) throw error(503, 'PayPal unavailable.');
  const base = getPayPalMode() === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
  const auth = Buffer.from(process.env.PAYPAL_CLIENT_ID + ':' + process.env.PAYPAL_CLIENT_SECRET).toString('base64');
  const token = await fetch(base + '/v1/oauth2/token', {
    method: 'POST', headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials', signal: AbortSignal.timeout(10000)
  });
  if (!token.ok) {
    console.warn('[paypal] OAuth rejected', { mode: getPayPalMode(), httpStatus: token.status });
    throw Object.assign(error(503, 'PayPal authentication is unavailable. Contact support before paying again.'), { providerCode: 'PAYPAL_AUTH_UNAVAILABLE' });
  }
  const { access_token } = await token.json();
  if (!access_token) throw error(503, 'PayPal authentication unavailable.');
  const res = await fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json', Prefer: 'return=representation',
      ...(requestId ? { 'PayPal-Request-Id': requestId } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const details = await res.json().catch(() => ({}));
    // Log only structured provider codes and correlation ID, never the request body,
    // authorization, buyer data, or full provider response.
    const safeCode = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : undefined;
    const providerName = safeCode(details.name);
    const issues = Array.isArray(details.details) ? details.details.map(x => safeCode(x?.issue)).filter(Boolean).slice(0,5) : [];
    const debugId = safeCode(details.debug_id) || safeCode(res.headers.get('paypal-debug-id'));
    const operation = path.endsWith('/capture') ? 'capture' : method === 'GET' ? 'lookup' : 'create';
    console.warn('[paypal] request rejected', { mode: getPayPalMode(), operation, httpStatus: res.status, providerName, issues, debugId });
    const missing = method === 'GET' && res.status === 404;
    const denied = res.status === 403;
    throw Object.assign(error(missing ? 409 : 503, missing
      ? 'PayPal cannot locate this saved order. Its payment history must be checked before another purchase.'
      : denied ? 'PayPal denied access to this order. Contact support to verify the payment account.'
      : 'PayPal could not confirm the payment status. Your checkout is saved; do not pay again.'), {
      providerStatus: res.status, providerName, providerIssues: issues, providerDebugId: debugId,
      providerCode: missing ? 'PAYPAL_ORDER_NOT_FOUND' : denied ? 'PAYPAL_ACCESS_DENIED' : 'PAYPAL_REQUEST_UNAVAILABLE'
    });
  }
  if(res.status===204)return null;
  return res.json();
}
module.exports = {
  call,
  create: (body, key) => call('/v2/checkout/orders', 'POST', body, key),
  get: id => call('/v2/checkout/orders/' + encodeURIComponent(id)),
  capture: (id, key) => call('/v2/checkout/orders/' + encodeURIComponent(id) + '/capture', 'POST', {}, key)
};
