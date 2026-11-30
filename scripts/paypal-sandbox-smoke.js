// Explicit one-off provider smoke test. No buyer login, approval, capture, or database writes.
const assert = require('node:assert/strict');
const { getPayPalMode, getWebsiteBaseUrl } = require('../src/config/paypal');
const provider = require('../src/services/paypalOrders.service');
const { buildOrderPayload, requestId, checkOrder } = require('../src/services/checkoutPolicy');
async function run() {
  assert.equal(getPayPalMode(), 'sandbox', 'Refusing provider smoke test outside Sandbox');
  const runId = process.argv[2];
  assert.match(runId || '', /^[A-Za-z0-9_-]{8,50}$/);
  const sub = {id:'sandbox-smoke-'+runId,checkoutAmountMinor:100,checkoutCurrency:'USD',plan:{name:'Sandbox QA — no capture'}};
  const origin = getWebsiteBaseUrl();
  const payload=buildOrderPayload(sub,{return_url:origin+'/pricing?paypal=success',cancel_url:origin+'/pricing?paypal=cancelled'});
  const key=requestId('order',sub.id);
  const created=await provider.create(payload,key);
  const payment={paypalOrderId:created.id,amount:1,currency:'USD'};
  const repeated=await provider.create(payload,key);
  assert.equal(created.id,repeated.id,'Duplicate request created another order');
  const state=checkOrder(await provider.get(created.id),sub,payment);
  assert.equal(state.status,'CREATED');
  assert.ok(state.approvalUrl,'Missing approval URL');
  assert.ok(!state.capture,'Unexpected capture');
  console.log('[sandbox-smoke] PASS real PayPal create, idempotent repeat, lookup, amount, approval URL; no capture');
}
run().catch(e=>{console.error('[sandbox-smoke] FAIL',e.providerStatus||e.status||e.name,e.providerCode||'');process.exitCode=1;});
