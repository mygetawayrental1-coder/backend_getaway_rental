const { randomUUID } = require('node:crypto');
const request = require('supertest');
// Only the external identity boundary is simulated. HTTP routes, middleware, Prisma and engine run normally.
jest.mock('../../src/services/authResolve.service', () => ({
  getUserFromBearerToken: async token => require('../../src/config/database').user.findUnique({where:{id:token}}),
  getUserFromBearerTokenOptional: async token => require('../../src/config/database').user.findUnique({where:{id:token}}),
}));

jest.mock('../../src/config/paypal', () => ({
  getPayPalMode: () => 'sandbox',
  getWebsiteBaseUrl: () => 'https://example.test',
  isPayPalConfigured: () => true
}));
jest.mock('../../src/services/paypalOrders.service', () => ({
  create: jest.fn(), get: jest.fn(), capture: jest.fn(),call:jest.fn()
}));

jest.mock('../../src/services/paypalSubscriptions.service',()=>({
  ...jest.requireActual('../../src/services/paypalSubscriptions.service'),
  plan:jest.fn(),create:jest.fn(),get:jest.fn(),cancel:jest.fn(),transactions:jest.fn()
}));
const enabled = process.env.RUN_CHECKOUT_DB_TESTS === '1';
if (enabled) {
  const url = new URL(process.env.DATABASE_URL);
  if (!['localhost','127.0.0.1'].includes(url.hostname) || url.pathname !== '/checkout_test')
    throw new Error('Checkout DB tests require a disposable local checkout_test database.');
}
const suite = enabled ? describe : describe.skip;
const prisma = require('../../src/config/database');
const engine = require('../../src/services/checkoutEngine.service');
const provider = require('../../src/services/paypalOrders.service');

suite('checkout engine with PostgreSQL and simulated PayPal', () => {
  let users = [], plans = [], coupons = [], orders;
  // Legacy checkout tests explicitly run with prepaid billing disabled;
  // the enabled lifecycle describe below turns it on per-test.
  let suiteFlag;
  beforeAll(()=>{suiteFlag=process.env.V21_PREPAID_BILLING_ENABLED;process.env.V21_PREPAID_BILLING_ENABLED='false';});
  afterAll(()=>{if(suiteFlag===undefined)delete process.env.V21_PREPAID_BILLING_ENABLED;else process.env.V21_PREPAID_BILLING_ENABLED=suiteFlag;});
  beforeEach(() => {
    users = []; plans = []; coupons = []; orders = new Map();
    provider.call.mockReset();
    provider.create.mockReset().mockImplementation(async (body, key) => {
      const prior = [...orders.values()].find(o => o.key === key);
      if (prior) return structuredClone(prior);
      const id = 'order-' + randomUUID();
      const order = { id, key, intent: 'CAPTURE', status: 'CREATED', purchase_units: structuredClone(body.purchase_units),
        links: [{ rel:'approve', href:'https://www.sandbox.paypal.com/checkoutnow?token=' + id }] };
      orders.set(id, order);
      return structuredClone(order);
    });
    provider.get.mockReset().mockImplementation(async id => {
      if (!orders.has(id)) throw new Error('Unknown order');
      return structuredClone(orders.get(id));
    });
    provider.capture.mockReset().mockImplementation(async id => {
      const order = orders.get(id);
      if (order.status !== 'APPROVED') throw new Error('Order not approved');
      order.status = 'COMPLETED';
      order.purchase_units[0].payments = { captures:[{ id:'capture-' + id, status:'COMPLETED', amount:order.purchase_units[0].amount }] };
      return structuredClone(order);
    });
  });
  afterEach(async () => {
    await prisma.adminActionAudit.deleteMany({where:{adminId:{in:users}}});
    await prisma.paymentReconciliation.deleteMany({where:{userId:{in:users}}});
    await prisma.payment.deleteMany({ where:{ userId:{ in:users } } });
    await prisma.userSubscription.deleteMany({ where:{ userId:{ in:users } } });
    await prisma.recurringSale.deleteMany({where:{agreement:{userId:{in:users}}}});
    await prisma.recurringAgreement.deleteMany({where:{userId:{in:users}}});
    await prisma.coupon.deleteMany({ where:{ id:{ in:coupons } } });
    await prisma.subscriptionPlan.deleteMany({ where:{ id:{ in:plans } } });
    await prisma.user.deleteMany({ where:{ id:{ in:users } } });
  });
  afterAll(async () => { await prisma.$disconnect(); });

  async function user() {
    const id = randomUUID();
    const u = await prisma.user.create({ data:{ clerkId:'ci-' + id, email:id+'@example.test', firstName:'Test', lastName:'Checkout', role:'END_USER', isActive:true } });
    users.push(u.id); return u;
  }
  async function plan(price=100) {
    const p = await prisma.subscriptionPlan.create({ data:{ name:'CI '+randomUUID(), price, duration:'Monthly', status:'Active' } });
    plans.push(p.id); return p;
  }
  async function coupon(planId) {
    const c = await prisma.coupon.create({ data:{ code:'CI-'+randomUUID(), discountType:'PERCENT', discountValue:10, maxUses:1, planId } });
    coupons.push(c.id); return c;
  }
  async function checkout() {
    const u=await user(), p=await plan();
    const sub=await engine.startCheckout(u.id,{ planId:p.id, expectedAmountMinor:10000 });
    const order=await engine.createOrder(u.id,sub.id,{});
    return {u,p,sub,order};
  }

  test('parallel checkout reuses a single pending subscription', async () => {
    const u=await user(), p=await plan();
    const results=await Promise.all([1,2].map(()=>engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:10000})));
    expect(results[0].id).toBe(results[1].id);
    expect(await prisma.userSubscription.count({where:{userId:u.id,status:'PENDING'}})).toBe(1);
  });
  test('price changes do not create an unconfirmed checkout', async () => {
    const u=await user(), p=await plan();
    await expect(engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:9999})).rejects.toMatchObject({status:409});
    expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(0);
  });
  test('$0 catalog plan cannot be checked out', async () => {
    const u=await user(), p=await plan(0);
    await expect(engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:0})).rejects.toMatchObject({status:404});
    expect(provider.create).not.toHaveBeenCalled();
  });
  test('coupon capacity reserved under concurrency and released on safe cancellation', async () => {
    const u=await user(), v=await user(), p=await plan(), c=await coupon(p.id);
    const results=await Promise.allSettled([u,v].map(x=>engine.startCheckout(x.id,{planId:p.id,couponId:c.id,expectedAmountMinor:9000})));
    const accepted=results.filter(x=>x.status==='fulfilled');
    expect(accepted).toHaveLength(1);
    expect((await prisma.coupon.findUnique({where:{id:c.id}})).usedCount).toBe(1);
    await engine.cancelCheckout(accepted[0].value.userId,accepted[0].value.id);
    expect((await prisma.coupon.findUnique({where:{id:c.id}})).usedCount).toBe(0);
  });
  test('provider timeout after creating order reuses durable request identity', async () => {
    const u=await user(), p=await plan();
    const sub=await engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:10000});
    const create=provider.create.getMockImplementation();
    provider.create.mockImplementationOnce(async (...args)=>{await create(...args);throw new Error('response lost');});
    await expect(engine.createOrder(u.id,sub.id,{})).rejects.toThrow('response lost');
    const result=await engine.createOrder(u.id,sub.id,{});
    expect(orders.size).toBe(1);
    expect(result.orderId).toBe([...orders.keys()][0]);
    expect(await prisma.payment.count({where:{userId:u.id}})).toBe(1);
  });
  test('captured payment with lost response activates exactly once', async () => {
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).status='APPROVED';
    const capture=provider.capture.getMockImplementation();
    provider.capture.mockImplementationOnce(async (...args)=>{await capture(...args);throw new Error('response lost');});
    await engine.finalize(order.orderId,u.id,'END_USER');
    await engine.finalize(order.orderId,u.id,'OWNER');
    expect(provider.capture).toHaveBeenCalledTimes(1);
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('ACTIVE');
    expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('OWNER');
    expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).status).toBe('paid');
  });
  test('unapproved checkout cancellation prevents later merchant capture', async () => {
    const {u,sub,order}=await checkout();
    await engine.cancelCheckout(u.id,sub.id);
    orders.get(order.orderId).status='APPROVED';
    await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({status:409});
    expect(provider.capture).not.toHaveBeenCalled();
  });
  test('cross-account verification is denied', async () => {
    const {order}=await checkout();
    const stranger=await user();
    await expect(engine.finalize(order.orderId,stranger.id,'END_USER')).rejects.toMatchObject({status:404});
    expect(provider.get).toHaveBeenCalledTimes(1); // createOrder's provider lookup only
  });
  test('provider mismatch is flagged, never activates', async () => {
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).purchase_units[0].amount.value='1.00';
    await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({status:409});
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutReviewReason).toBe('PROVIDER_ORDER_MISMATCH');
    expect(provider.capture).not.toHaveBeenCalled();
  });
  test('database activation failure after provider capture rolls back and worker repairs without charging again', async () => {
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).status='APPROVED';
    // Inject a real database write failure, not a mocked checkout implementation.
    await prisma.$executeRawUnsafe(`CREATE FUNCTION ci_reject_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'ACTIVE' AND OLD.status = 'PENDING' THEN RAISE EXCEPTION 'CI activation failure'; END IF; RETURN NEW; END; $$`);
    try {
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ci_reject_activation BEFORE UPDATE ON "UserSubscription" FOR EACH ROW EXECUTE FUNCTION ci_reject_activation()`);
      await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toThrow();
      expect(orders.get(order.orderId).status).toBe('COMPLETED');
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('PENDING');
      expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('END_USER');
      expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).status).toBe('created');
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS ci_reject_activation ON "UserSubscription"');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS ci_reject_activation()');
    }
    await require('../../src/services/paymentRecovery.service').recoverPayments();
    expect(provider.capture).toHaveBeenCalledTimes(1);
    expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).status).toBe('paid');
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('ACTIVE');
    expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('OWNER');
  });
  test('uncertain capture past idempotency window is flagged instead of retried', async () => {
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).status='APPROVED';
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutCaptureStartedAt:new Date(Date.now()-6*3600000)}});
    await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({status:409});
    expect(provider.capture).not.toHaveBeenCalled();
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutReviewReason).toBe('CAPTURE_UNCERTAIN');
  });
  test('already captured payment can activate even after the retry safety window', async () => {
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).status='APPROVED';
    await provider.capture(order.orderId);
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutCaptureStartedAt:new Date(Date.now()-6*3600000)}});
    await engine.finalize(order.orderId,u.id,'END_USER');
    expect(provider.capture).toHaveBeenCalledTimes(1);
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('ACTIVE');
  });
  test('unknown webhook does not prevent a later valid event from recovering', async () => {
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).status='APPROVED';
    const unknown='unknown-'+randomUUID(), valid='valid-'+randomUUID();
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutNextCheckAt:new Date(Date.now()+3600000)}});
    try {
      await prisma.payPalWebhookEvent.createMany({data:[{id:unknown,mode:'sandbox',orderId:'absent',eventType:'CHECKOUT.ORDER.APPROVED'}, {id:valid,mode:'sandbox',orderId:order.orderId,eventType:'CHECKOUT.ORDER.APPROVED'}]});
      await require('../../src/services/paymentRecovery.service').recoverPayments();
      const a=await prisma.payPalWebhookEvent.findUnique({where:{id:unknown}});
      const b=await prisma.payPalWebhookEvent.findUnique({where:{id:valid}});
      expect(a.processedAt).toBeNull();
      expect(a.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
      expect(b.processedAt).not.toBeNull();
      expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('OWNER');
    } finally {
      await prisma.payPalWebhookEvent.deleteMany({where:{id:{in:[unknown,valid]}}});
    }
  });

  test('legacy missing PayPal order is routed to review without cancelling or recapturing', async () => {
    const {u,sub,order}=await checkout();
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutAmountMinor:null,checkoutMode:null,checkoutStartedAt:null,checkoutRequestId:null}});
    provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
    await expect(engine.createOrder(u.id,sub.id,{})).rejects.toMatchObject({status:409,providerCode:'PAYPAL_ORDER_NOT_FOUND'});
    const saved=await prisma.userSubscription.findUnique({where:{id:sub.id}});
    expect(saved.status).toBe('PENDING');
    expect(saved.checkoutReviewReason).toBe('PAYPAL_ORDER_NOT_FOUND');
    expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).paypalOrderId).toBe(order.orderId);
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(provider.capture).not.toHaveBeenCalled();
  });
  test('legacy voided order can be cancelled without deleting financial history', async () => {
    const {u,sub,order}=await checkout();
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutAmountMinor:null,checkoutMode:null,checkoutStartedAt:null,checkoutRequestId:null}});
    orders.get(order.orderId).status='VOIDED';
    await engine.cancelCheckout(u.id,sub.id);
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('CANCELLED');
    expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).paypalOrderId).toBe(order.orderId);
    expect(provider.capture).not.toHaveBeenCalled();
  });
  test('temporary PayPal outage preserves a resumable checkout', async () => {
    const {u,sub}=await checkout();
    provider.get.mockRejectedValueOnce(Object.assign(new Error('Unavailable'),{providerStatus:503,status:503}));
    await expect(engine.createOrder(u.id,sub.id,{})).rejects.toMatchObject({status:503});
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutReviewReason).toBeNull();
  });

  test('HTTP purchase workflow: quote, save, create, verify, owner access, repeat verify', async () => {
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/subscriptions', require('../../src/routes/subscription.routes'));
    app.use('/payments', require('../../src/routes/payment.routes'));
    app.get('/auth/me', require('../../src/middleware/auth').authenticate, require('../../src/controllers/auth.controller').getMe);
    const u = await user(), p = await plan();
    const headers = {Authorization:'Bearer '+u.id};
    expect((await request(app).post('/payments/create-order').send({subscriptionId:'no-session'})).status).toBe(401);
    const subscription = await request(app).post('/subscriptions').set(headers).send({planId:p.id,expectedAmountMinor:10000});
    expect(subscription.status).toBe(201);
    expect(subscription.body.needsPayment).toBe(true);
    const id = subscription.body.data.id;
    const saved = await request(app).get('/payments/checkout').set(headers);
    expect(saved.body.data).toMatchObject({id,amount:100,status:'PENDING'});
    const created = await request(app).post('/payments/create-order').set(headers).send({subscriptionId:id});
    expect(created.status).toBe(200);
    expect(created.body.data.approvalUrl).toMatch(/^https:\/\/www\.sandbox\.paypal\.com/);
    const orderId = created.body.data.orderId;
    const repeated = await request(app).post('/payments/create-order').set(headers).send({subscriptionId:id});
    expect(repeated.body.data.orderId).toBe(orderId);
    expect(orders.size).toBe(1);
    const unapproved = await request(app).post('/payments/verify').set(headers).send({orderId});
    expect(unapproved.body.code).toBe('PAYMENT_NOT_CONFIRMED');
    orders.get(orderId).status='APPROVED';
    const verified = await request(app).post('/payments/verify').set(headers).send({orderId});
    expect(verified.status).toBe(200);
    expect(verified.body.data).toMatchObject({status:'paid',subscriptionId:id});
    const profile = await request(app).get('/auth/me').set(headers);
    expect(profile.status).toBe(200);
    expect(profile.body.data).toMatchObject({role:'OWNER',hasActiveSubscription:true,subscription:{id}});
    const repeatedVerify=await request(app).post('/payments/verify').set(headers).send({orderId});
    expect(repeatedVerify.status).toBe(200);
    expect(provider.capture).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/payments/checkout').set(headers)).body.data).toBeNull();
  });

  test('V2 missing order with no capture attempt closes and permits another purchase',async()=>{
    const {u,sub,order}=await checkout();
    provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
    await expect(engine.createOrder(u.id,sub.id,{})).rejects.toMatchObject({providerCode:'CHECKOUT_CLOSED'});
    expect(await engine.currentCheckout(u.id)).toBeNull();
    expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).paypalOrderId).toBe(order.orderId);
    const next=await engine.startCheckout(u.id,{planId:(await plan()).id});
    expect(next.id).not.toBe(sub.id);
    orders.get(order.orderId).status='APPROVED';
    await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({status:409});
    expect(provider.capture).not.toHaveBeenCalled();
  });
  test('missing order with capture marker remains blocked',async()=>{
    const {u,sub,order}=await checkout();
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutCaptureStartedAt:new Date()}});
    provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
    await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({providerCode:'PAYPAL_ORDER_NOT_FOUND'});
    expect((await engine.currentCheckout(u.id)).checkoutReviewReason).toBe('PAYPAL_ORDER_NOT_FOUND');
    provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
    await expect(engine.cancelCheckout(u.id,sub.id)).rejects.toMatchObject({status:409});
  });
  test('old unpaid V2 checkout expires and returns coupon capacity',async()=>{
    const u=await user(),p=await plan(),c=await coupon(p.id);
    const sub=await engine.startCheckout(u.id,{planId:p.id,couponId:c.id});
    await engine.createOrder(u.id,sub.id,{});
    await prisma.userSubscription.update({where:{id:sub.id},data:{createdAt:new Date(Date.now()-25*3600000)}});
    await engine.expireCheckout(sub.id,u.id);
    expect(await engine.currentCheckout(u.id)).toBeNull();
    expect((await prisma.coupon.findUnique({where:{id:c.id}})).usedCount).toBe(0);
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutResolution).toBe('CHECKOUT_EXPIRED_UNPAID');
  });
  test('legacy 404 admin resolution requires evidence and retains original order',async()=>{
    const {u,sub,order}=await checkout(), a=await user();
    await prisma.user.update({where:{id:a.id},data:{role:'ADMIN'}});
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutAmountMinor:null,checkoutMode:null,checkoutStartedAt:null,checkoutRequestId:null,checkoutReviewReason:'PAYPAL_ORDER_NOT_FOUND'}});
    const evidence={confirmedNoCapture:true,note:'Merchant transaction history checked for this exact order; no capture.'};
    await expect(engine.resolveLegacyCheckout(u.id,sub.id,evidence)).rejects.toMatchObject({status:403});
    await expect(engine.resolveLegacyCheckout(a.id,sub.id,{confirmedNoCapture:false,note:evidence.note})).rejects.toMatchObject({status:400});
    await expect(engine.resolveLegacyCheckout(a.id,sub.id,evidence)).rejects.toMatchObject({status:409});
    provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
    await engine.resolveLegacyCheckout(a.id,sub.id,evidence);
    expect(await engine.currentCheckout(u.id)).toBeNull();
    const closed=await prisma.userSubscription.findUnique({where:{id:sub.id}});
    expect(closed).toMatchObject({status:'CANCELLED',checkoutResolvedBy:a.id,checkoutResolutionNote:evidence.note});
    expect((await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).paypalOrderId).toBe(order.orderId);
  });

  test('allowlisted sandbox legacy fixture can be reset and repurchased without erasing payment history',async()=>{
    const {u,sub,order}=await checkout(), stranger=await user();
    await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutAmountMinor:null,checkoutMode:null,checkoutStartedAt:null,checkoutRequestId:null,checkoutReviewReason:'PAYPAL_ORDER_NOT_FOUND'}});
    const prevMode=process.env.PAYPAL_MODE, prevIds=process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS;
    try {
      process.env.PAYPAL_MODE='sandbox';process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS=sub.id+':'+order.orderId;
      expect(engine.checkoutResponse(await engine.currentCheckout(u.id)).sandboxResetAvailable).toBe(true);
      await expect(engine.cancelCheckout(stranger.id,sub.id)).rejects.toMatchObject({status:404});
      process.env.PAYPAL_MODE='live';
      provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
      await expect(engine.cancelCheckout(u.id,sub.id)).rejects.toMatchObject({status:409});
      process.env.PAYPAL_MODE='sandbox';
      process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS=sub.id+':wrong-order';
      provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
      await expect(engine.cancelCheckout(u.id,sub.id)).rejects.toMatchObject({status:409});
      process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS=sub.id+':'+order.orderId;
      await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutCaptureStartedAt:new Date()}});
      provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
      await expect(engine.cancelCheckout(u.id,sub.id)).rejects.toMatchObject({status:409});
      await prisma.userSubscription.update({where:{id:sub.id},data:{checkoutCaptureStartedAt:null}});
      provider.get.mockRejectedValueOnce(Object.assign(new Error('Denied'),{providerStatus:403,status:503}));
      await expect(engine.cancelCheckout(u.id,sub.id)).rejects.toMatchObject({status:503});
      provider.get.mockRejectedValueOnce(Object.assign(new Error('Not found'),{providerStatus:404}));
      await engine.cancelCheckout(u.id,sub.id);
      expect(await engine.currentCheckout(u.id)).toBeNull();
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutResolution).toBe('SANDBOX_LEGACY_TEST_RESET');
      expect(await prisma.payment.findUnique({where:{subscriptionId:sub.id}})).toMatchObject({paypalOrderId:order.orderId,status:'created'});
      const replacement=await engine.startCheckout(u.id,{planId:(await plan()).id});
      expect((await engine.createOrder(u.id,replacement.id)).approvalUrl).toMatch(/sandbox\.paypal\.com/);
      orders.get(order.orderId).status='APPROVED';
      await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({status:409});
      expect(provider.capture).not.toHaveBeenCalled();
    } finally {
      if(prevMode===undefined)delete process.env.PAYPAL_MODE;else process.env.PAYPAL_MODE=prevMode;
      if(prevIds===undefined)delete process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS;else process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS=prevIds;
    }
  });

  test('billing preview cannot charge or modify historical purchased benefits', async()=>{
    const u=await user(),p=await plan(100),target=await plan(200);
    const current=await prisma.userSubscription.create({data:{userId:u.id,planId:p.id,status:'ACTIVE',endDate:new Date('9999-12-31T00:00:00Z')}});
    await prisma.user.update({where:{id:u.id},data:{role:'OWNER'}});
    const app=require('express')();app.use(require('express').json());app.use('/subscriptions',require('../../src/routes/subscription.routes'));
    expect((await request(app).post('/subscriptions/change-preview').send({planId:target.id})).status).toBe(401);
    const result=await request(app).post('/subscriptions/change-preview').set('Authorization','Bearer '+u.id).send({planId:target.id});
    expect(result.status).toBe(200);
    expect(result.body.data).toMatchObject({kind:'LEGACY_REVIEW',available:false});
    expect(await prisma.userSubscription.findUnique({where:{id:current.id}})).toMatchObject({status:'ACTIVE',endDate:current.endDate,billingModel:null});
    expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(1);
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.capture).not.toHaveBeenCalled();
  });
  test('database rejects partial billing terms and automatic renewal without a valid model',async()=>{
    const u=await user(),p=await plan();
    const sub=await prisma.userSubscription.create({data:{userId:u.id,planId:p.id,status:'ACTIVE',endDate:new Date('9999-12-31T00:00:00Z')}});
    await expect(prisma.userSubscription.update({where:{id:sub.id},data:{billingInterval:'MONTH'}})).rejects.toThrow();
    await expect(prisma.userSubscription.update({where:{id:sub.id},data:{billingModel:'PREPAID',billingInterval:'MONTH',billingPaidMinor:100,autoRenew:true}})).rejects.toThrow();
    expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).billingModel).toBeNull();
  });

  describe('enabled V2.1 prepaid lifecycle',()=>{
    const lifecycle=require('../../src/services/subscriptionLifecycle.service');
    const billing=require('../../src/services/billingPeriod.service');
    let previous;
    beforeEach(()=>{previous=process.env.V21_PREPAID_BILLING_ENABLED;process.env.V21_PREPAID_BILLING_ENABLED='true'});
    afterEach(()=>{if(previous===undefined)delete process.env.V21_PREPAID_BILLING_ENABLED;else process.env.V21_PREPAID_BILLING_ENABLED=previous});
    async function pay(u,p,options={}){
      const sub=await engine.startCheckout(u.id,{planId:p.id,...options});
      if(sub.status==='ACTIVE')return sub;
      const order=await engine.createOrder(u.id,sub.id,{});
      orders.get(order.orderId).status='APPROVED';
      await engine.finalize(order.orderId,u.id,'END_USER');
      return prisma.userSubscription.findUnique({where:{id:sub.id}});
    }
    async function quote(u,target){
      const app=require('express')();app.use(require('express').json());app.use('/subscriptions',require('../../src/routes/subscription.routes'));
      const q=await request(app).post('/subscriptions/change-preview').set('Authorization','Bearer '+u.id).send({planId:target.id});
      expect(q.status).toBe(200);return q.body.data;
    }
    const changeArgs=q=>({billingAction:'REPLACE',sourceSubscriptionId:q.sourceSubscriptionId,quoteId:q.quoteId,expectedAmountMinor:q.amountMinor,expectedCreditMinor:q.creditMinor,acceptLegacyReplacement:true});
    test('monthly and yearly periods begin at verified payment; replay never extends term',async()=>{
      const u=await user(),p=await plan(100);
      const sub=await engine.startCheckout(u.id,{planId:p.id});
      expect(sub.billingModel).toBeNull();
      const order=await engine.createOrder(u.id,sub.id,{});
      orders.get(order.orderId).status='APPROVED';
      await engine.finalize(order.orderId,u.id,'END_USER');
      const first=await prisma.userSubscription.findUnique({where:{id:sub.id}});
      expect(first).toMatchObject({billingModel:'PREPAID',billingInterval:'MONTH',billingPaidMinor:10000,autoRenew:false});
      expect(first.endDate).toEqual(billing.periodEnd(first.startDate,'MONTH'));
      await engine.finalize(order.orderId,u.id,'OWNER');
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).endDate).toEqual(first.endDate);
      const v=await user(),y=await plan(300);
      const yearly=await prisma.subscriptionPlan.update({where:{id:y.id},data:{duration:'Yearly'}});
      const year=await pay(v,yearly);
      expect(year.endDate).toEqual(billing.periodEnd(year.startDate,'YEAR'));
    });
    test('upgrade uses saved credit and atomically replaces prior plan only after payment',async()=>{
      const u=await user(),low=await plan(100),hi=await plan(200);
      await prisma.subscriptionPlan.update({where:{id:hi.id},data:{maxProperties:2}});
      const prior=await pay(u,low),q=await quote(u,hi);
      expect(q.kind).toBe('UPGRADE');
      const args=changeArgs(q);
      const pending=await engine.startCheckout(u.id,{planId:hi.id,...args});
      expect((await prisma.userSubscription.findUnique({where:{id:prior.id}})).status).toBe('ACTIVE');
      expect((await engine.startCheckout(u.id,{planId:hi.id,...args})).id).toBe(pending.id);
      await expect(lifecycle.cancel(u.id,{sourceSubscriptionId:prior.id,immediate:true,confirmImmediate:true})).rejects.toMatchObject({status:409});
      const order=await engine.createOrder(u.id,pending.id,{});
      orders.get(order.orderId).status='APPROVED';
      await engine.finalize(order.orderId,u.id,'OWNER');
      expect((await prisma.userSubscription.findUnique({where:{id:prior.id}})).status).toBe('CANCELLED');
      expect((await prisma.userSubscription.findUnique({where:{id:pending.id}}))).toMatchObject({status:'ACTIVE',billingPaidMinor:20000,billingCreditMinor:q.creditMinor});
      expect(await prisma.userSubscription.count({where:{userId:u.id,status:'ACTIVE'}})).toBe(1);
    });
    test('refunding the source invalidates an approved but uncaptured upgrade; the buyer can safely cancel it and re-quote',async()=>{
      const u=await user(),actor=await user(),low=await plan(100),hi=await plan(200);
      await prisma.user.update({where:{id:actor.id},data:{role:'ADMIN'}});
      await prisma.subscriptionPlan.update({where:{id:hi.id},data:{maxProperties:2}});
      const prior=await pay(u,low),q=await quote(u,hi);
      const pending=await engine.startCheckout(u.id,{planId:hi.id,...changeArgs(q)});
      const replacement=await engine.createOrder(u.id,pending.id,{});
      orders.get(replacement.orderId).status='APPROVED';
      const original=await prisma.payment.findUnique({where:{subscriptionId:prior.id}});
      orders.get(original.paypalOrderId).purchase_units[0].payments.captures[0].status='PARTIALLY_REFUNDED';
      await engine.reconcileRefund(original.paypalOrderId,'PAYMENT.CAPTURE.REFUNDED');
      const financial=require('../../src/services/financialReconciliation.service');
      await financial.resolve(actor.id,'checkout',prior.id,{expectedReason:'PAYMENT_PARTIALLY_REFUNDED',retainedMinor:7500,confirmedMerchantHistory:true,note:'Confirmed partial refund in the merchant transaction ledger.'});
      const saved=await engine.currentCheckout(u.id);
      expect(engine.checkoutResponse(saved)).toMatchObject({id:pending.id,quoteInvalidated:true,canResume:false,canCancel:true});
      expect(saved.billingCreditLossMinor).toBe(Math.min(q.creditMinor,2500));
      await expect(engine.finalize(replacement.orderId,u.id,'OWNER')).rejects.toMatchObject({providerCode:'SAVED_QUOTE_INVALIDATED'});
      expect(provider.capture).toHaveBeenCalledTimes(1);
      await engine.cancelCheckout(u.id,pending.id);
      expect((await prisma.userSubscription.findUnique({where:{id:prior.id}}))).toMatchObject({status:'ACTIVE',billingPaidMinor:7500});
      expect((await prisma.userSubscription.findUnique({where:{id:pending.id}})).status).toBe('CANCELLED');
      const next=await quote(u,hi);
      expect(next.creditMinor).toBeLessThan(q.creditMinor);
      expect(next.amountMinor).toBeGreaterThan(q.amountMinor);
    });
    test('repeated source refunds never impair more than the actual credit used by the successor',async()=>{
      const u=await user(),actor=await user(),low=await plan(100),hi=await plan(200);
      await prisma.user.update({where:{id:actor.id},data:{role:'ADMIN'}});
      await prisma.subscriptionPlan.update({where:{id:hi.id},data:{maxProperties:2}});
      const prior=await pay(u,low);
      await prisma.userSubscription.update({where:{id:prior.id},data:{startDate:new Date(Date.now()-20*86400000),endDate:new Date(Date.now()+10*86400000)}});
      const q=await quote(u,hi),replacement=await pay(u,hi,changeArgs(q));
      expect(q.creditMinor).toBeGreaterThan(0);expect(q.creditMinor).toBeLessThan(5000);
      const original=await prisma.payment.findUnique({where:{subscriptionId:prior.id}});
      const capture=orders.get(original.paypalOrderId).purchase_units[0].payments.captures[0];
      const financial=require('../../src/services/financialReconciliation.service');
      capture.status='PARTIALLY_REFUNDED';await engine.reconcileRefund(original.paypalOrderId,'PAYMENT.CAPTURE.REFUNDED');
      await financial.resolve(actor.id,'checkout',prior.id,{expectedReason:'PAYMENT_PARTIALLY_REFUNDED',retainedMinor:5000,confirmedMerchantHistory:true,note:'Confirmed the first partial refund in the merchant ledger.'});
      const first=await prisma.userSubscription.findUnique({where:{id:replacement.id}});
      expect(first).toMatchObject({billingCreditLossMinor:q.creditMinor,billingPaidMinor:20000-q.creditMinor,status:'ACTIVE'});
      capture.status='REFUNDED';await engine.reconcileRefund(original.paypalOrderId,'PAYMENT.CAPTURE.REFUNDED');
      await financial.resolve(actor.id,'checkout',prior.id,{expectedReason:'REFUNDED_REPLACEMENT_CREDIT',retainedMinor:0,confirmedMerchantHistory:true,note:'Confirmed the final full refund in the merchant ledger.'});
      expect(await prisma.userSubscription.findUnique({where:{id:replacement.id}})).toMatchObject({billingCreditLossMinor:q.creditMinor,billingPaidMinor:first.billingPaidMinor,status:'ACTIVE'});
      expect(await prisma.paymentReconciliation.count({where:{userId:u.id}})).toBe(2);
    });
    test('cancel abandoned upgrade preserves current plan and stale quotes cannot charge',async()=>{
      const u=await user(),low=await plan(100),hi=await plan(200);
      const prior=await pay(u,low),q=await quote(u,hi);
      await prisma.subscriptionPlan.update({where:{id:hi.id},data:{price:201}});
      await expect(engine.startCheckout(u.id,{planId:hi.id,...changeArgs(q)})).rejects.toMatchObject({status:409});
      const q2=await quote(u,hi),pending=await engine.startCheckout(u.id,{planId:hi.id,...changeArgs(q2)});
      await engine.cancelCheckout(u.id,pending.id);
      expect((await prisma.userSubscription.findUnique({where:{id:prior.id}})).status).toBe('ACTIVE');
    });
    test('schedule downgrade, undo, cancel at period end, expiry and manual renewal',async()=>{
      const u=await user(),low=await plan(100),high=await plan(200);
      const p=await prisma.subscriptionPlan.update({where:{id:high.id},data:{maxProperties:3}});
      const current=await pay(u,p),q=await quote(u,low);
      expect(q.action).toBe('SCHEDULE');
      expect((await lifecycle.schedule(u.id,{sourceSubscriptionId:current.id,planId:low.id,quoteId:q.quoteId})).billingNextPlanId).toBe(low.id);
      await lifecycle.clearSchedule(u.id,{sourceSubscriptionId:current.id});
      expect((await lifecycle.cancel(u.id,{sourceSubscriptionId:current.id})).billingCancelAt).toEqual(current.endDate);
      expect((await prisma.userSubscription.findUnique({where:{id:current.id}})).status).toBe('ACTIVE');
      await lifecycle.clearSchedule(u.id,{sourceSubscriptionId:current.id});
      const start=new Date(Date.now()-35*86400000),end=new Date(Date.now()-86400000);
      await prisma.userSubscription.update({where:{id:current.id},data:{startDate:start,endDate:end}});
      expect(await require('../../src/services/subscriptionAccess.service').getActiveSubscription(u.id)).toBeNull();
      await engine.locked(u.id,tx=>lifecycle.expireInTransaction(tx,u.id));
      expect((await prisma.userSubscription.findUnique({where:{id:current.id}})).status).toBe('EXPIRED');
      const renewed=await pay(u,low,{billingAction:'RENEW'});
      expect(renewed.billingIntent).toBe('RENEW');
      expect(renewed.status).toBe('ACTIVE');
    });
    test('same-plan prepaid renewal extends from current end, not payment date',async()=>{
      const u=await user(),p=await plan(100);
      const current=await pay(u,p);
      const renewed=await pay(u,p,{billingAction:'RENEW',sourceSubscriptionId:current.id,expectedAmountMinor:10000});
      expect(renewed.billingIntent).toBe('RENEW');
      expect(renewed.startDate).toEqual(current.endDate);
      expect(renewed.endDate).toEqual(billing.periodEnd(current.endDate,'MONTH'));
      expect((await prisma.userSubscription.findUnique({where:{id:current.id}}))).toMatchObject({status:'CANCELLED',billingEndedReason:'RENEWED'});
      expect(await prisma.userSubscription.count({where:{userId:u.id,status:'ACTIVE'}})).toBe(1);
    });
    test('historical purchased benefits stay active until explicit replacement or cancellation',async()=>{
      const u=await user(),low=await plan(100),high=await plan(200);
      const prior=await prisma.userSubscription.create({data:{userId:u.id,planId:low.id,status:'ACTIVE',endDate:new Date('9999-12-31T00:00:00Z')}});
      await prisma.user.update({where:{id:u.id},data:{role:'OWNER'}});
      const q=await quote(u,high);
      expect(q).toMatchObject({requiresLegacyConsent:true,creditMinor:0,amountMinor:20000});
      await expect(engine.startCheckout(u.id,{planId:high.id,...changeArgs(q),acceptLegacyReplacement:false})).rejects.toMatchObject({status:400});
      await expect(lifecycle.cancel(u.id,{sourceSubscriptionId:prior.id})).rejects.toMatchObject({status:400});
      expect((await prisma.userSubscription.findUnique({where:{id:prior.id}})).status).toBe('ACTIVE');
    });
  });

  describe('opt-in recurring billing with verified provider history',()=>{
    const service=require('../../src/services/recurringBilling.service');
    const pp=require('../../src/services/paypalSubscriptions.service');
    const lifecycle=require('../../src/services/subscriptionLifecycle.service');
    let env,remote,sales,remotePlan;
    beforeEach(()=>{
      env={...process.env};process.env.V21_PREPAID_BILLING_ENABLED='true';process.env.V21_RECURRING_BILLING_ENABLED='true';
      remote=null;sales=[];
      remotePlan={id:'P-TEST123',status:'ACTIVE',billing_cycles:[{tenure_type:'REGULAR',total_cycles:0,frequency:{interval_unit:'MONTH',interval_count:1},pricing_scheme:{fixed_price:{currency_code:'USD',value:'100.00'}}}],payment_preferences:{auto_bill_outstanding:false,payment_failure_threshold:1}};
      pp.plan.mockReset().mockImplementation(async()=>structuredClone(remotePlan));
      pp.create.mockReset().mockImplementation(async body=>{remote=remote||{id:'I-'+randomUUID(),custom_id:body.custom_id,plan_id:body.plan_id,status:'APPROVAL_PENDING',quantity:'1',links:[{rel:'approve',href:'https://www.sandbox.paypal.com/checkoutnow?token=agreement'}]};return {id:remote.id,status:remote.status,links:remote.links}});
      pp.get.mockReset().mockImplementation(async()=>structuredClone(remote));
      pp.transactions.mockReset().mockImplementation(async()=>({transactions:structuredClone(sales)}));
      pp.cancel.mockReset().mockImplementation(async()=>{remote.status='CANCELLED'});
    });
    afterEach(()=>{for(const k of ['V21_PREPAID_BILLING_ENABLED','V21_RECURRING_BILLING_ENABLED','PAYPAL_RECURRING_PLAN_MAP']){if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k]}});
    async function fixture(){
      const u=await user(),p=await plan(100);
      process.env.PAYPAL_RECURRING_PLAN_MAP=JSON.stringify({sandbox:{[p.id]:'P-TEST123'}});
      return {u,p,args:{planId:p.id,expectedAmountMinor:10000,consent:true}};
    }
    function sale(id='sale-'+randomUUID(),status='COMPLETED',value='100.00',time=new Date()){return {id,status,time:time.toISOString(),amount_with_breakdown:{gross_amount:{currency_code:'USD',value}}}}
    test('consent, authoritative plan validation, no activation merely from buyer approval',async()=>{
      const {u,p,args}=await fixture();
      await expect(service.start(u.id,{...args,consent:false})).rejects.toMatchObject({status:400});
      remotePlan.payment_preferences.auto_bill_outstanding=true;
      await expect(service.start(u.id,args)).rejects.toMatchObject({status:409});
      remotePlan.payment_preferences.auto_bill_outstanding=false;
      const a=await service.start(u.id,args);
      expect(a.approvalUrl).toMatch(/sandbox\.paypal\.com/);
      expect((await service.start(u.id,args)).id).toBe(a.id);
      expect(pp.create).toHaveBeenCalledTimes(1);
      await expect(engine.startCheckout(u.id,{planId:p.id})).rejects.toMatchObject({status:409});
      remote.status='ACTIVE';await service.verify(u.id,a.id);
      expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('END_USER');
      expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(0);
      const v=await user();await expect(service.verify(v.id,a.id)).rejects.toMatchObject({status:404});
      await expect(service.cancel(v.id,a.id)).rejects.toMatchObject({status:404});
    });
    test('provider reference survives details outage; retry cannot create another agreement',async()=>{
      const {u,args}=await fixture();
      pp.get.mockRejectedValueOnce(Object.assign(new Error('Details unavailable'),{status:503}));
      await expect(service.start(u.id,args)).rejects.toMatchObject({status:503});
      const saved=await service.currentAgreement(u.id);
      expect(saved.providerId).toBe(remote.id);
      expect(service.publicAgreement(saved).approvalUrl).toBeNull();
      const result=await service.verify(u.id,saved.id);
      expect(result.approvalUrl).toMatch(/sandbox\.paypal\.com/);
      expect(pp.create).toHaveBeenCalledTimes(1);
    });
    test('cancel interrupted creation uses the same provider request id and releases only after confirmation',async()=>{
      const {u,p,args}=await fixture();
      pp.create.mockRejectedValueOnce(Object.assign(new Error('Create outcome unknown'),{status:503}));
      await expect(service.start(u.id,args)).rejects.toMatchObject({status:503});
      const saved=await service.currentAgreement(u.id);
      expect(saved.providerId).toBeNull();
      await expect(engine.startCheckout(u.id,{planId:p.id})).rejects.toMatchObject({status:409});
      const cancelled=await service.cancel(u.id,saved.id);
      expect(cancelled.status).toBe('CANCELLED');
      expect(pp.create.mock.calls[0][1]).toBe(pp.create.mock.calls[1][1]);
      expect(await service.currentAgreement(u.id)).toBeNull();
      expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(0);
      expect((await engine.startCheckout(u.id,{planId:p.id})).status).toBe('PENDING');
    });
    test('verified sale activates once, renewal extends one period, cancellation preserves paid access',async()=>{
      const {u,args}=await fixture(),a=await service.start(u.id,args);
      remote.status='ACTIVE';sales=[sale()];
      await service.verify(u.id,a.id);
      const first=await prisma.userSubscription.findFirst({where:{userId:u.id,status:'ACTIVE'}});
      expect(first).toMatchObject({billingModel:'RECURRING',billingPaidMinor:10000,autoRenew:true});
      await service.verify(u.id,a.id);
      expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(1);
      const start=new Date(Date.now()-35*86400000),end=new Date(Date.now()-86400000);
      await prisma.userSubscription.update({where:{id:first.id},data:{startDate:start,endDate:end}});
      await engine.locked(u.id,tx=>lifecycle.expireInTransaction(tx,u.id));
      sales.push(sale());
      await service.verify(u.id,a.id);
      expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(2);
      const active=await prisma.userSubscription.findFirst({where:{userId:u.id,status:'ACTIVE'}});
      expect(active.recurringSaleId).toBe(sales[1].id);
      const cancelled=await service.cancel(u.id,a.id);
      expect(cancelled.status).toBe('CANCELLED');
      expect(await prisma.userSubscription.findUnique({where:{id:active.id}})).toMatchObject({status:'ACTIVE',autoRenew:false,billingCancelAt:active.endDate});
      expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('OWNER');
    });
    test('failed renewal never extends access; wrong amount triggers review',async()=>{
      const {u,args}=await fixture(),a=await service.start(u.id,args);
      remote.status='SUSPENDED';sales=[sale(undefined,'FAILED')];
      await service.verify(u.id,a.id);
      expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(0);
      remote.status='ACTIVE';sales.push(sale(undefined,'COMPLETED','99.00'));
      const result=await service.verify(u.id,a.id);
      expect(result.reviewRequired).toBe(true);
      expect(await prisma.userSubscription.count({where:{userId:u.id}})).toBe(0);
    });
    test('refund reconciliation never grants duplicate access',async()=>{
      const {u,args}=await fixture(),a=await service.start(u.id,args);
      remote.status='ACTIVE';sales=[sale()];
      await service.verify(u.id,a.id);
      sales[0].status='REFUNDED';await service.verify(u.id,a.id);
      expect(await prisma.userSubscription.count({where:{userId:u.id,status:'ACTIVE'}})).toBe(0);
      expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('END_USER');
      sales[0].status='COMPLETED';await service.verify(u.id,a.id);
      expect(await prisma.userSubscription.count({where:{userId:u.id,status:'ACTIVE'}})).toBe(0);
    });
    test('recurring partial refund is reconciled only after confirmed stop, and repeated scans do not reopen it',async()=>{
      const {u,p,args}=await fixture(),a=await service.start(u.id,args);
      const actor=await user();await prisma.user.update({where:{id:actor.id},data:{role:'ADMIN'}});
      remote.status='ACTIVE';sales=[sale()];await service.verify(u.id,a.id);
      sales[0].status='PARTIALLY_REFUNDED';await service.verify(u.id,a.id);
      const reconcile=require('../../src/services/financialReconciliation.service');
      const body={expectedReason:'RECURRING_PAYMENT_REVERSED',retainedMinor:7000,confirmedMerchantHistory:true,note:'Verified settled recurring partial refund in merchant activity.'};
      await expect(reconcile.resolve(actor.id,'sale',sales[0].id,body)).rejects.toMatchObject({status:409});
      expect((await service.cancel(u.id,a.id)).status).toBe('CANCELLED');
      const result=await reconcile.resolve(actor.id,'sale',sales[0].id,body);
      expect(result).toMatchObject({retainedMinor:7000,creditLossMinor:3000});
      expect(await prisma.userSubscription.findUnique({where:{recurringSaleId:sales[0].id}})).toMatchObject({status:'ACTIVE',billingPaidMinor:7000,autoRenew:false});
      await service.verify(u.id,a.id);
      expect(await service.currentAgreement(u.id)).toBeNull();
      expect(await prisma.recurringSale.findUnique({where:{id:sales[0].id}})).toMatchObject({retainedMinor:7000,reviewedStatus:'PARTIALLY_REFUNDED'});
      expect(await prisma.paymentReconciliation.count({where:{userId:u.id}})).toBe(1);
    });
    test('disabled recurring creation and existing paid account are protected',async()=>{
      const {u,p,args}=await fixture();
      process.env.V21_RECURRING_BILLING_ENABLED='false';
      await expect(service.start(u.id,args)).rejects.toMatchObject({status:503});
      process.env.V21_RECURRING_BILLING_ENABLED='true';
      await prisma.userSubscription.create({data:{userId:u.id,planId:p.id,status:'ACTIVE',endDate:new Date('9999-12-31T00:00:00Z')}});
      await expect(service.start(u.id,args)).rejects.toMatchObject({status:409});
      expect(pp.create).not.toHaveBeenCalled();
    });
    test('cancellation waits for pending sale resolution and event replay waits for provider history',async()=>{
      const {u,p,args}=await fixture(),a=await service.start(u.id,args);
      remote.status='ACTIVE';
      const tx=sale(undefined,'PENDING');
      await expect(service.reconcileEvent(remote.id,tx.id,'PAYMENT.SALE.COMPLETED')).rejects.toMatchObject({status:503});
      sales=[tx];await service.verify(u.id,a.id);
      expect((await service.cancel(u.id,a.id)).status).toBe('CANCEL_REQUESTED');
      await expect(engine.startCheckout(u.id,{planId:p.id})).rejects.toMatchObject({status:409});
      sales[0].status='DECLINED';
      expect((await service.verify(u.id,a.id)).status).toBe('CANCELLED');
      expect(await service.currentAgreement(u.id)).toBeNull();
      expect((await engine.startCheckout(u.id,{planId:p.id})).status).toBe('PENDING');
    });
    test('expiry reminders are idempotent across concurrent workers',async()=>{
      const u=await user(),p=await plan(0);
      const sub=await engine.startCheckout(u.id,{planId:p.id});
      await prisma.userSubscription.update({where:{id:sub.id},data:{endDate:new Date(Date.now()+86400000)}});
      await Promise.all([lifecycle.expiryReminders(),lifecycle.expiryReminders()]);
      expect(await prisma.notification.count({where:{userId:u.id,type:'subscription_expiring'}})).toBe(1);
    });
  });

  test('completed historical order is explicitly settled and cannot restart checkout',async()=>{
    const {u,sub,order}=await checkout();
    orders.get(order.orderId).status='APPROVED';
    await engine.finalize(order.orderId,u.id,'END_USER');
    await prisma.userSubscription.update({where:{id:sub.id},data:{status:'CANCELLED'}});
    await expect(engine.finalize(order.orderId,u.id,'OWNER')).rejects.toMatchObject({status:409,providerCode:'PAYMENT_ALREADY_SETTLED'});
    expect(provider.capture).toHaveBeenCalledTimes(1);
  });

  describe('Section 2 plan entitlements and publication lifecycle',()=>{
    const ent=require('../../src/services/propertyEntitlements.service');
    const access=require('../../src/services/subscriptionAccess.service');
    let priorFlag;
    beforeEach(()=>{priorFlag=process.env.V21_ENTITLEMENTS_ENABLED;process.env.V21_ENTITLEMENTS_ENABLED='true'});
    afterEach(()=>{if(priorFlag===undefined)delete process.env.V21_ENTITLEMENTS_ENABLED;else process.env.V21_ENTITLEMENTS_ENABLED=priorFlag});
    async function listing(u,name,status='Active'){
      return prisma.property.create({data:{ownerId:u.id,propertyName:name,location:'CI City',status,images:JSON.stringify(['1','2','3','4','5','6']),icalUrls:JSON.stringify({airbnb:'https://example.test/a',vrbo:'https://example.test/b'}),personalWebsiteUrl:'https://example.test',socialMediaUrls:JSON.stringify({facebook:'https://facebook.com/test'}),virtualTourUrl:'https://youtube.com/watch?v=test',cityClassified:true,isFeatured:true}});
    }
    async function fixture(){
      const u=await user(),high=await plan(0),low=await plan(0);
      await prisma.subscriptionPlan.update({where:{id:high.id},data:{maxProperties:3,maxPhotos:20,maxCalendarSyncs:2,personalWebsiteLink:true,socialMediaLinks:true,virtualTourLink:true,cityClassifiedListing:true,homepageFeaturedListing:true}});
      await prisma.subscriptionPlan.update({where:{id:low.id},data:{maxProperties:1,maxPhotos:5,maxCalendarSyncs:1,bookingManagement:false,supportType:'EMAIL'}});
      const sub=await engine.startCheckout(u.id,{planId:high.id});
      const a=await listing(u,'First'),b=await listing(u,'Second'),c=await listing(u,'Suspended','Inactive');
      return {u,high,low,sub,a,b,c};
    }
    test('downgrade hides excess listings and premium features without erasing stored data; upgrade restores eligible listings only',async()=>{
      const {u,high,low,sub,a,b,c}=await fixture();
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id})})).toBe(2);
      await prisma.userSubscription.update({where:{id:sub.id},data:{planId:low.id}});
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id})})).toBe(1);
      await ent.chooseListings(u.id,[b.id]);
      expect(await prisma.property.count({where:ent.publicWhere({id:a.id})})).toBe(0);
      const [visible]=await ent.publicRows([await prisma.property.findUnique({where:{id:b.id}})]);
      expect(visible).toMatchObject({id:b.id,images:['1','2','3','4','5'],personalWebsiteUrl:null,socialMediaUrls:null,virtualTourUrl:null,cityClassified:false,isFeatured:false});
      expect(visible.icalUrls).toBeUndefined();
      const saved=await prisma.property.findUnique({where:{id:b.id}});
      expect(JSON.parse(saved.images)).toHaveLength(6);
      expect(saved.personalWebsiteUrl).toBe('https://example.test');
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id},'homepageFeaturedListing')})).toBe(0);
      await expect(ent.assertCalendar(b.id,'vrbo','https://example.test/b')).rejects.toMatchObject({status:403});
      await ent.assertCalendar(b.id,'airbnb','https://example.test/a');
      await expect(ent.assertNewBooking(b.id)).rejects.toMatchObject({status:404});
      expect((await access.assertListingPayload(u.id,{personalWebsiteUrl:'https://new.test'})).allowed).toBe(false);
      expect((await access.assertListingPayload(u.id,ent.changedPayload(saved,{images:saved.images,personalWebsiteUrl:saved.personalWebsiteUrl}))).allowed).toBe(true);
      await prisma.userSubscription.update({where:{id:sub.id},data:{planId:high.id}});
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id})})).toBe(2);
      expect(await prisma.property.count({where:ent.publicWhere({id:c.id})})).toBe(0);
      expect((await ent.publicRows([saved]))[0].personalWebsiteUrl).toBe('https://example.test');
    });
    test('cancel and repurchase hide and restore listings but preserve administrator and owner suspension',async()=>{
      const {u,high,sub,a,b,c}=await fixture();
      await ent.setPublication(u.id,b.id,false);
      await prisma.userSubscription.update({where:{id:sub.id},data:{status:'CANCELLED'}});
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id})})).toBe(0);
      expect(await prisma.property.count({where:{ownerId:u.id}})).toBe(3);
      await engine.startCheckout(u.id,{planId:high.id});
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id})})).toBe(1);
      expect(await prisma.property.count({where:ent.publicWhere({id:a.id})})).toBe(1);
      await expect(ent.setPublication(u.id,c.id,true)).rejects.toMatchObject({status:409});
      await ent.setPublication(u.id,b.id,true);
      expect(await prisma.property.count({where:ent.publicWhere({ownerId:u.id})})).toBe(2);
    });
    test('public reads stop immediately at expiry even before reconciliation; foreign listing selection rejected',async()=>{
      const {u,sub,a,b}=await fixture(),v=await user(),p=await plan(0);
      await engine.startCheckout(v.id,{planId:p.id});
      await expect(ent.chooseListings(v.id,[a.id])).rejects.toMatchObject({status:400});
      const start=new Date(Date.now()-35*86400000),end=new Date(Date.now()-1000);
      await prisma.userSubscription.update({where:{id:sub.id},data:{billingModel:'PREPAID',billingInterval:'MONTH',billingPaidMinor:0,startDate:start,endDate:end}});
      expect(await prisma.property.count({where:ent.publicWhere({id:{in:[a.id,b.id]}})})).toBe(0);
      const summary=await access.getSubscriptionSummary(u.id);
      expect(summary).toMatchObject({hasActiveSubscription:false,savedListingCount:3,entitlementMode:true});
    });
    test('expired host can view and complete existing stay but cannot create new host bookings or access another owner booking',async()=>{
      const {u,sub,a}=await fixture(),v=await user();
      const booking=await prisma.booking.create({data:{propertyId:a.id,guestName:'Guest',guestEmail:'guest@example.test',checkin:new Date('2027-01-01'),checkout:new Date('2027-01-03'),nights:2,nightlyRate:100,totalAmount:200,status:'CONFIRMED'}});
      await prisma.userSubscription.update({where:{id:sub.id},data:{status:'CANCELLED'}});
      await prisma.user.update({where:{id:u.id},data:{role:'END_USER'}});
      const app=require('express')();app.use(require('express').json());app.use('/bookings',require('../../src/routes/booking.routes'));
      const auth=(req,id)=>req.set('Authorization','Bearer '+id);
      const mine=await auth(request(app).get('/bookings/owner/orders'),u.id);
      expect(mine.status).toBe(200);expect(mine.body.data.some(x=>x.id===booking.id)).toBe(true);
      expect((await auth(request(app).patch('/bookings/'+booking.id+'/ongoing'),v.id)).status).toBe(403);
      expect((await auth(request(app).patch('/bookings/'+booking.id+'/ongoing'),u.id)).status).toBe(200);
      expect((await auth(request(app).patch('/bookings/'+booking.id+'/complete'),u.id)).status).toBe(200);
      expect((await prisma.booking.findUnique({where:{id:booking.id}})).status).toBe('COMPLETED');
    });
  });

  describe('Section 3 payment reliability',()=>{
    const inbox=require('../../src/services/paymentEventInbox.service');
    let eventIds=[],previousFlag;
    beforeEach(()=>{eventIds=[];previousFlag=process.env.PAYMENT_RECOVERY_ENABLED;process.env.PAYMENT_RECOVERY_ENABLED='true'});
    afterEach(async()=>{await prisma.payPalWebhookEvent.deleteMany({where:{id:{in:eventIds}}});if(previousFlag===undefined)delete process.env.PAYMENT_RECOVERY_ENABLED;else process.env.PAYMENT_RECOVERY_ENABLED=previousFlag});
    async function event(type,resource){
      const id='WH-'+randomUUID();eventIds.push(id);
      await inbox.ingest({id,event_type:type,resource});
      return prisma.payPalWebhookEvent.findUnique({where:{id}});
    }
    async function paid(){
      const result=await checkout();
      orders.get(result.order.orderId).status='APPROVED';
      await engine.finalize(result.order.orderId,result.u.id,'END_USER');
      return result;
    }
    test('same saved checkout cannot silently change the buyer-confirmed amount',async()=>{
      const {u,p,sub}=await checkout();
      await prisma.subscriptionPlan.update({where:{id:p.id},data:{price:120}});
      await expect(engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:12000})).rejects.toMatchObject({providerCode:'SAVED_QUOTE_CHANGED'});
      expect((await engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:10000})).id).toBe(sub.id);
      expect(provider.create).toHaveBeenCalledTimes(1);
    });
    test('full external refund revokes only its own entitlement and is idempotent',async()=>{
      const {u,sub,order}=await paid();
      const capture=orders.get(order.orderId).purchase_units[0].payments.captures[0];
      capture.status='REFUNDED';
      const e=await event('PAYMENT.CAPTURE.REFUNDED',{supplementary_data:{related_ids:{order_id:order.orderId}}});
      const results=await Promise.all([inbox.processEvent(e),inbox.processEvent(e)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await prisma.payment.findUnique({where:{paypalOrderId:order.orderId}})).status).toBe('refunded');
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('CANCELLED');
      expect((await prisma.user.findUnique({where:{id:u.id}})).role).toBe('END_USER');
      expect((await prisma.payPalWebhookEvent.findUnique({where:{id:e.id}})).attempts).toBe(1);
      await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({providerCode:'PAYMENT_REFUNDED'});
      expect(provider.capture).toHaveBeenCalledTimes(1);
    });
    test('partial refund preserves the paid record and creates a manual review',async()=>{
      const {u,sub,order}=await paid();
      orders.get(order.orderId).purchase_units[0].payments.captures[0].status='PARTIALLY_REFUNDED';
      const e=await event('PAYMENT.CAPTURE.REFUNDED',{supplementary_data:{related_ids:{order_id:order.orderId}}});
      expect(await inbox.processEvent(e)).toBe(true);
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutReviewReason).toBe('PAYMENT_PARTIALLY_REFUNDED');
      expect((await prisma.payment.findUnique({where:{paypalOrderId:order.orderId}})).status).toBe('paid');
      expect((await engine.currentCheckout(u.id)).id).toBe(sub.id);
    });
    test('pending capture notification cannot initiate a charge',async()=>{
      const {order}=await checkout();
      orders.get(order.orderId).status='APPROVED';
      const e=await event('PAYMENT.CAPTURE.PENDING',{supplementary_data:{related_ids:{order_id:order.orderId}}});
      expect(await inbox.processEvent(e)).toBe(false);
      expect(provider.capture).not.toHaveBeenCalled();
      expect((await prisma.payPalWebhookEvent.findUnique({where:{id:e.id}})).lastErrorCode).toBe('PAYMENT_NOT_CONFIRMED');
    });
    test('historical settled notification is acknowledged without reactivating access',async()=>{
      const {sub,order}=await paid();
      await prisma.userSubscription.update({where:{id:sub.id},data:{status:'CANCELLED'}});
      const e=await event('CHECKOUT.ORDER.APPROVED',{id:order.orderId});
      expect(await inbox.processEvent(e)).toBe(true);
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).status).toBe('CANCELLED');
      expect(provider.capture).toHaveBeenCalledTimes(1);
    });
    test('verified dispute is matched to the correct capture and remains visible for review without recapturing',async()=>{
      const {u,sub,order}=await paid();
      const capture=orders.get(order.orderId).purchase_units[0].payments.captures[0];
      const id='PP-D-'+randomUUID();
      provider.call.mockResolvedValueOnce({dispute_id:id,status:'OPEN',disputed_transactions:[{seller_transaction_id:capture.id}]});
      const e=await event('CUSTOMER.DISPUTE.CREATED',{dispute_id:id});
      expect(await inbox.processEvent(e)).toBe(false);
      expect(provider.call).toHaveBeenCalledWith('/v1/customer/disputes/'+id);
      expect((await prisma.payPalWebhookEvent.findUnique({where:{id:e.id}})).lastErrorCode).toBe('DISPUTE_REVIEW_REQUIRED');
      expect((await prisma.userSubscription.findUnique({where:{id:sub.id}})).checkoutReviewReason).toBe('PAYMENT_DISPUTE_REVIEW');
      await expect(engine.finalize(order.orderId,u.id,'OWNER')).rejects.toMatchObject({status:409});
      expect(provider.capture).toHaveBeenCalledTimes(1);
    });
    test('event replay with changed identity is rejected and original row retained',async()=>{
      const {order}=await checkout();
      const e=await event('CHECKOUT.ORDER.APPROVED',{id:order.orderId});
      await expect(inbox.ingest({id:e.id,event_type:'PAYMENT.CAPTURE.REFUNDED',resource:{supplementary_data:{related_ids:{order_id:order.orderId}}}})).rejects.toMatchObject({status:409});
      expect((await prisma.payPalWebhookEvent.findUnique({where:{id:e.id}})).eventType).toBe('CHECKOUT.ORDER.APPROVED');
    });
  });

  describe('audited financial exception resolution',()=>{
    const reconciliation=require('../../src/services/financialReconciliation.service');
    const inbox=require('../../src/services/paymentEventInbox.service');
    let ids=[],priorFlag;
    beforeEach(()=>{ids=[];priorFlag=process.env.PAYMENT_RECOVERY_ENABLED;process.env.PAYMENT_RECOVERY_ENABLED='true'});
    afterEach(async()=>{await prisma.payPalWebhookEvent.deleteMany({where:{id:{in:ids}}});if(priorFlag===undefined)delete process.env.PAYMENT_RECOVERY_ENABLED;else process.env.PAYMENT_RECOVERY_ENABLED=priorFlag});
    async function admin(){const u=await user();return prisma.user.update({where:{id:u.id},data:{role:'ADMIN'}})}
    async function paid(){const v=await checkout();orders.get(v.order.orderId).status='APPROVED';await engine.finalize(v.order.orderId,v.u.id,'END_USER');return v}
    async function event(type,resource){const id='WH-'+randomUUID();ids.push(id);await inbox.ingest({id,event_type:type,resource});return prisma.payPalWebhookEvent.findUnique({where:{id}})}
    const evidence=(expectedReason,retainedMinor)=>({expectedReason,retainedMinor,confirmedMerchantHistory:true,note:'Merchant transaction history checked for exact captured amount.'});
    test('partial refund is audited, preserves entitlement and reduces available paid credit once',async()=>{
      const {u,sub,order}=await paid(),actor=await admin();
      await prisma.userSubscription.update({where:{id:sub.id},data:{billingModel:'PREPAID',billingInterval:'MONTH',billingPaidMinor:10000,endDate:new Date(Date.now()+20*86400000)}});
      orders.get(order.orderId).purchase_units[0].payments.captures[0].status='PARTIALLY_REFUNDED';
      const e=await event('PAYMENT.CAPTURE.REFUNDED',{supplementary_data:{related_ids:{order_id:order.orderId}}});
      await inbox.processEvent(e);
      const payload=evidence('PAYMENT_PARTIALLY_REFUNDED',7500);
      await expect(reconciliation.resolve(u.id,'checkout',sub.id,payload)).rejects.toMatchObject({status:403});
      await expect(reconciliation.resolve(actor.id,'checkout',sub.id,{...payload,retainedMinor:10001})).rejects.toMatchObject({status:400});
      const result=await reconciliation.resolve(actor.id,'checkout',sub.id,payload);
      expect(result).toMatchObject({adminId:actor.id,retainedMinor:7500,previousRetainedMinor:10000,eventIds:[e.id]});
      expect(await prisma.userSubscription.findUnique({where:{id:sub.id}})).toMatchObject({status:'ACTIVE',billingPaidMinor:7500,checkoutReviewReason:null});
      expect(await prisma.payment.findUnique({where:{paypalOrderId:order.orderId}})).toMatchObject({amount:100,status:'paid',retainedMinor:7500});
      await expect(reconciliation.resolve(actor.id,'checkout',sub.id,payload)).rejects.toMatchObject({status:409});
      expect(await prisma.paymentReconciliation.count({where:{userId:u.id}})).toBe(1);
      expect((await engine.finalize(order.orderId,u.id,'OWNER')).status).toBe('paid');
      expect(provider.capture).toHaveBeenCalledTimes(1);
    });
    test('open dispute cannot be cleared; resolved zero-retained dispute revokes only its term and replay cannot reactivate',async()=>{
      const {u,sub,order}=await paid(),actor=await admin();
      const capture=orders.get(order.orderId).purchase_units[0].payments.captures[0];
      const id='PP-D-'+randomUUID(),remote={dispute_id:id,status:'OPEN',disputed_transactions:[{seller_transaction_id:capture.id}]};
      provider.call.mockImplementation(async()=>structuredClone(remote));
      const e=await event('CUSTOMER.DISPUTE.CREATED',{dispute_id:id});
      await inbox.processEvent(e);
      await expect(reconciliation.resolve(actor.id,'checkout',sub.id,evidence('PAYMENT_DISPUTE_REVIEW',0))).rejects.toMatchObject({status:409});
      remote.status='RESOLVED';
      await reconciliation.resolve(actor.id,'checkout',sub.id,evidence('PAYMENT_DISPUTE_REVIEW',0));
      expect(await prisma.payment.findUnique({where:{paypalOrderId:order.orderId}})).toMatchObject({status:'reversed',retainedMinor:0});
      expect(await prisma.userSubscription.findUnique({where:{id:sub.id}})).toMatchObject({status:'CANCELLED',checkoutReviewReason:null});
      await prisma.payPalWebhookEvent.update({where:{id:e.id},data:{nextAttemptAt:new Date(Date.now()-1000)}});
      expect(await inbox.processEvent(await prisma.payPalWebhookEvent.findUnique({where:{id:e.id}}))).toBe(true);
      await expect(engine.finalize(order.orderId,u.id,'END_USER')).rejects.toMatchObject({providerCode:'PAYMENT_ALREADY_SETTLED'});
      expect(provider.capture).toHaveBeenCalledTimes(1);
    });
    test('new distinct refund event reopens an already reconciled partial refund',async()=>{
      const {sub,order}=await paid(),actor=await admin();
      orders.get(order.orderId).purchase_units[0].payments.captures[0].status='PARTIALLY_REFUNDED';
      const resource={supplementary_data:{related_ids:{order_id:order.orderId}}};
      const first=await event('PAYMENT.CAPTURE.REFUNDED',resource);await inbox.processEvent(first);
      await reconciliation.resolve(actor.id,'checkout',sub.id,evidence('PAYMENT_PARTIALLY_REFUNDED',8000));
      const second=await event('PAYMENT.CAPTURE.REFUNDED',resource);await inbox.processEvent(second);
      await expect(reconciliation.resolve(actor.id,'checkout',sub.id,evidence('PAYMENT_PARTIALLY_REFUNDED',9000))).rejects.toMatchObject({status:400});
      await reconciliation.resolve(actor.id,'checkout',sub.id,evidence('PAYMENT_PARTIALLY_REFUNDED',6000));
      expect(await prisma.payment.findUnique({where:{paypalOrderId:order.orderId}})).toMatchObject({retainedMinor:6000,amount:100});
    });
  });

  test('native payment API preserves approved mobile deep-link scheme and rejects arbitrary redirects',async()=>{
    const u=await user(),p=await plan();
    const sub=await engine.startCheckout(u.id,{planId:p.id,expectedAmountMinor:10000});
    const app=require('express')();app.use(require('express').json());app.use('/payments',require('../../src/routes/payment.routes'));
    const auth=req=>req.set('Authorization','Bearer '+u.id);
    const order=await auth(request(app).post('/payments/create-order')).send({subscriptionId:sub.id,returnUrl:'mgwr://payment/success',cancelUrl:'mgwr://payment/cancel'});
    expect(order.status).toBe(200);expect(order.body.data).toMatchObject({orderId:expect.any(String),amount:100,currency:'USD',approvalUrl:expect.stringContaining('sandbox.paypal.com')});
    expect(provider.create.mock.calls[0][0].application_context).toMatchObject({return_url:'mgwr://payment/success',cancel_url:'mgwr://payment/cancel'});
    orders.get(order.body.data.orderId).status='APPROVED';
    const verified=await auth(request(app).post('/payments/verify')).send({orderId:order.body.data.orderId});
    expect(verified.status).toBe(200);expect(verified.body.data).toMatchObject({status:'paid',subscriptionId:sub.id});
    const v=await user(),next=await engine.startCheckout(v.id,{planId:p.id});
    await engine.createOrder(v.id,next.id,{returnUrl:'https://evil.test',cancelUrl:'mgwr://payment/other'});
    expect(provider.create.mock.calls[1][0].application_context.return_url).toMatch(/^https:\/\/example\.test\/pricing\?/);
    expect(provider.create.mock.calls[1][0].application_context.cancel_url).toMatch(/^https:\/\/example\.test\/pricing\?/);
  });

  test('customer billing history is private, paginated and distinguishes verified payment records',async()=>{
    const u=await user(),v=await user(),p=await plan();
    const sub=await engine.startCheckout(u.id,{planId:p.id});
    const order=await engine.createOrder(u.id,sub.id,{});
    const app=require('express')();app.use('/subscriptions',require('../../src/routes/subscription.routes'));
    const read=(actor,query)=>request(app).get('/subscriptions/history'+query).set('Authorization','Bearer '+actor.id);
    expect((await request(app).get('/subscriptions/history')).status).toBe(401);
    expect((await read(v,'?kind=orders')).body.data.rows).toEqual([]);
    expect((await read(u,'?kind=orders')).body.data.rows[0]).toMatchObject({receiptAvailable:false,reference:null,retainedMinor:null});
    orders.get(order.orderId).status='APPROVED';await engine.finalize(order.orderId,u.id,'END_USER');
    const paid=await read(u,'?kind=orders&limit=1');
    expect(paid.status).toBe(200);expect(paid.headers['cache-control']).toContain('no-store');
    expect(paid.body.data).toMatchObject({total:1,hasMore:false,rows:[{status:'paid',receiptAvailable:true,amountMinor:10000,retainedMinor:10000}]});
    expect(paid.body.data.rows[0]).not.toHaveProperty('userId');
    const terms=await read(u,'?kind=terms');expect(terms.body.data.rows[0]).toMatchObject({id:sub.id,status:'ACTIVE'});
    expect(terms.body.data.rows[0]).not.toHaveProperty('checkoutRequestBody');
    expect((await read(u,'?kind=terms&page=2&limit=1')).body.data.rows).toEqual([]);
    expect((await read(u,'?kind=orders&limit=999')).status).toBe(400);
    expect((await read(u,'?kind=unknown')).status).toBe(400);
    expect((await read(u,'?kind=sales')).body.data.rows).toEqual([]);
  });

  test('admin plan changes are audited and cannot silently change committed entitlements',async()=>{
    const customer=await user(),admin=await user(),p=await plan(0);
    await prisma.user.update({where:{id:admin.id},data:{role:'ADMIN'}});
    const app=require('express')();app.use(require('express').json());app.use('/subscriptions',require('../../src/routes/subscription.routes'));
    const read=actor=>request(app).get('/subscriptions/admin/audit').set('Authorization','Bearer '+actor.id);
    expect((await read(customer)).status).toBe(403);
    const auth=req=>req.set('Authorization','Bearer '+admin.id);
    await engine.startCheckout(customer.id,{planId:p.id,expectedAmountMinor:0});
    expect((await auth(request(app).put('/subscriptions/plans/'+p.id)).send({maxProperties:5})).status).toBe(409);
    expect((await auth(request(app).delete('/subscriptions/plans/'+p.id))).status).toBe(200);
    expect(await prisma.subscriptionPlan.findUnique({where:{id:p.id}})).toMatchObject({status:'Inactive',maxProperties:1});
    expect((await read(admin)).body.data.rows).toEqual(expect.arrayContaining([expect.objectContaining({action:'PLAN_DEACTIVATED',targetId:p.id,adminId:admin.id})]));
  });

  test('cancelling linked booking closes request and releases internal calendar block atomically',async()=>{
    const owner=await user(),admin=await user();
    await prisma.user.update({where:{id:admin.id},data:{role:'ADMIN'}});
    const property=await prisma.property.create({data:{ownerId:owner.id,propertyName:'CI booking',location:'Test',guests:2,nightlyRate:100}});
    const checkin=new Date('2090-02-01T00:00:00Z'),checkout=new Date('2090-02-02T00:00:00Z');
    const reqRow=await prisma.guestRequest.create({data:{propertyId:property.id,fullName:'Guest',email:'guest@example.test',status:'ACCEPTED',checkin,checkout}});
    const row=await prisma.booking.create({data:{propertyId:property.id,guestRequestId:reqRow.id,guestName:'Guest',guestEmail:'guest@example.test',status:'CONFIRMED',checkin,checkout,nights:1,nightlyRate:100,totalAmount:100}});
    await require('../../src/services/ical.service').createEventForInternalBooking(row);
    const app=require('express')();app.use(require('express').json());app.use('/bookings',require('../../src/routes/booking.routes'));
    const response=await request(app).patch('/bookings/'+row.id+'/cancel').set('Authorization','Bearer '+admin.id).send({reason:'CI test'});
    expect(response.status).toBe(200);
    expect(await prisma.booking.findUnique({where:{id:row.id}})).toMatchObject({status:'CANCELLED'});
    expect(await prisma.guestRequest.findUnique({where:{id:reqRow.id}})).toMatchObject({status:'CLOSED'});
    expect(await prisma.icalEvent.count({where:{propertyId:property.id,inquiryId:row.id}})).toBe(0);
    expect(await prisma.adminActionAudit.findFirst({where:{targetId:row.id}})).toMatchObject({action:'BOOKING_CANCELLED',adminId:admin.id});
  });

  test('manual grant revoke is scoped, confirmed and audited without affecting paid access',async()=>{
    const admin=await user(),customer=await user(),p=await plan(0);
    await prisma.user.update({where:{id:admin.id},data:{role:'ADMIN'}});
    const app=require('express')();app.use(require('express').json());app.use('/subscriptions',require('../../src/routes/subscription.routes'));
    const path='/subscriptions/admin/users/'+customer.id+'/subscriptions';
    const auth=req=>req.set('Authorization','Bearer '+admin.id);
    const assigned=await auth(request(app).post(path)).send({planId:p.id,expectedSubscriptionId:null,reason:'CI grant'});
    expect(assigned.status).toBe(200);
    const subscriptionId=assigned.body.data.id;
    expect((await auth(request(app).post(path+'/revoke')).send({subscriptionId,confirm:false,reason:'CI revoke'})).status).toBe(400);
    expect((await auth(request(app).post(path+'/revoke')).send({subscriptionId,confirm:true,reason:'CI revoke'})).status).toBe(200);
    expect(await prisma.user.findUnique({where:{id:customer.id}})).toMatchObject({role:'END_USER'});
    expect(await prisma.adminActionAudit.count({where:{targetId:customer.id,action:'MANUAL_SUBSCRIPTION_REVOKED'}})).toBe(1);
  });

  test('guest request history is private, scoped to authenticated requester and contains no private notes',async()=>{
    const guest=await user(),other=await user(),owner=await user();
    const property=await prisma.property.create({data:{ownerId:owner.id,propertyName:'CI request history',location:'Test',guests:2}});
    const row=await prisma.guestRequest.create({data:{propertyId:property.id,guestClerkId:guest.id,fullName:'Guest',email:guest.email,message:'private text'}});
    const app=require('express')();app.use('/guest-requests',require('../../src/routes/guestRequest.routes'));
    const get=actor=>request(app).get('/guest-requests/guest/my').set('Authorization','Bearer '+actor.id);
    expect((await request(app).get('/guest-requests/guest/my')).status).toBe(401);
    expect((await get(other)).body.data).toEqual([]);
    const response=await get(guest);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body.data[0]).toMatchObject({id:row.id,status:'NEW'});
    expect(response.body.data[0]).not.toHaveProperty('message');
    expect(response.body.data[0]).not.toHaveProperty('email');
  });

});
