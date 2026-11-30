const { getPayPalMode } = require('../config/paypal');

async function verifyPayPalWebhook(req) {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId || !process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) {
    throw new Error('PayPal webhook verification is not configured');
  }
  const base = getPayPalMode() === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
  const headers = {
    auth_algo: req.get('paypal-auth-algo'),
    cert_url: req.get('paypal-cert-url'),
    transmission_id: req.get('paypal-transmission-id'),
    transmission_sig: req.get('paypal-transmission-sig'),
    transmission_time: req.get('paypal-transmission-time'),
  };
  if (Object.values(headers).some(v => !v)) return false;
  const auth = Buffer.from(process.env.PAYPAL_CLIENT_ID + ':' + process.env.PAYPAL_CLIENT_SECRET).toString('base64');
  const tokenRes = await fetch(base + '/v1/oauth2/token', {
    method: 'POST', headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials', signal: AbortSignal.timeout(10000),
  });
  if (!tokenRes.ok) throw new Error('PayPal verification unavailable');
  const { access_token } = await tokenRes.json();
  const result = await fetch(base + '/v1/notifications/verify-webhook-signature', {
    method: 'POST', headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...headers, webhook_id: webhookId, webhook_event: req.body }), signal: AbortSignal.timeout(10000),
  });
  if (!result.ok) throw new Error('PayPal verification unavailable');
  return (await result.json()).verification_status === 'SUCCESS';
}
module.exports = { verifyPayPalWebhook };
