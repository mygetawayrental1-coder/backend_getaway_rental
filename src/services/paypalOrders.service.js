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
  if (!token.ok) throw error(503, 'PayPal authentication unavailable.');
  const { access_token } = await token.json();
  if (!access_token) throw error(503, 'PayPal authentication unavailable.');
  const res = await fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json', Prefer: 'return=representation',
      ...(requestId ? { 'PayPal-Request-Id': requestId } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw Object.assign(error(503, 'PayPal status is temporarily unavailable. Do not pay again.'), { providerStatus: res.status });
  return res.json();
}
module.exports = {
  create: (body, key) => call('/v2/checkout/orders', 'POST', body, key),
  get: id => call('/v2/checkout/orders/' + encodeURIComponent(id)),
  capture: (id, key) => call('/v2/checkout/orders/' + encodeURIComponent(id) + '/capture', 'POST', {}, key)
};
