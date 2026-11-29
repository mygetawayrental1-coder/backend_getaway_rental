const prisma = require('../config/database');
const { getPayPalMode, getWebsiteBaseUrl, isPayPalConfigured } = require('../config/paypal');
const provider = require('./paypalOrders.service');
const { error, minor, quoteMinor, requestId, approvalUrl, checkOrder } = require('./checkoutPolicy');
const include = { plan: true, coupon: true, payment: true };
const REVIEW = 'Payment needs review. Do not make another payment.';
const now = () => new Date();

// A per-user database lock serializes checkout creation, activation and admin assignment.
// Serializable isolation plus partial unique indexes guard concurrent writers.
async function locked(userId, fn) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
        return fn(tx);
      }, { isolationLevel: 'Serializable', timeout: 15000 });
    } catch (e) {
      if (!['P2034','P2002'].includes(e.code) || attempt === 2) throw e;
    }
  }
}

async function startCheckout(userId, { planId, couponId, couponCode, code, expectedAmountMinor }) {
  if (typeof planId !== 'string' || !planId) throw error(400, 'Select a plan.');
  return locked(userId, async tx => {
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user?.isActive || user.role === 'ADMIN') throw error(403, 'Customer account required.');
    const existing = await tx.userSubscription.findFirst({ where: { userId, status: 'ACTIVE' }, include });
    if (existing) throw error(409, 'You already have an active subscription.');
    const pending = await tx.userSubscription.findFirst({ where: { userId, status: 'PENDING' }, include });
    const couponInput = String(couponCode || code || '').trim();
    if (pending) {
      if (pending.planId === planId && (couponId ? pending.couponId === couponId : couponInput ?
        pending.coupon?.code.toUpperCase() === couponInput.toUpperCase() : !pending.couponId)) return pending;
      throw error(409, 'Resume or safely cancel the existing checkout before changing plans.');
    }
    // Do not permit another charge when a previously captured, unfulfilled payment exists.
    const unresolved = await tx.userSubscription.findFirst({ where: { userId, checkoutReviewReason: { not: null } } });
    if (unresolved) throw error(409, REVIEW);
    const plan = await tx.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!plan || plan.status !== 'Active') throw error(404, 'This plan is no longer available.');
    let coupon = null;
    if (couponId || couponInput) {
      coupon = couponId ? await tx.coupon.findUnique({ where: { id: couponId } }) :
        await tx.coupon.findFirst({ where: { code: { equals: couponInput, mode: 'insensitive' } } });
      if (!coupon || !coupon.isActive || (coupon.expiresAt && coupon.expiresAt <= now()) ||
          (coupon.planId && coupon.planId !== planId) || (coupon.maxUses != null && coupon.usedCount >= coupon.maxUses))
        throw error(400, 'Coupon is not available for this plan.');
    }
    const amount = quoteMinor(plan, coupon);
    if (expectedAmountMinor !== undefined && (!Number.isInteger(expectedAmountMinor) || expectedAmountMinor !== amount))
      throw error(409, 'The price has changed. Refresh pricing and confirm the updated amount.');
    if (amount && !isPayPalConfigured()) throw error(503, 'Payment service temporarily unavailable.');
    // Reserve coupon capacity before accepting payment. Release only after safe cancellation.
    if (coupon) await tx.coupon.update({ where: { id: coupon.id }, data: { usedCount: { increment: 1 } } });
    const sub = await tx.userSubscription.create({ data: {
      userId, planId, couponId: coupon?.id, status: amount ? 'PENDING' : 'ACTIVE',
      endDate: new Date('9999-12-31T00:00:00.000Z'),
      checkoutAmountMinor: amount, checkoutCurrency: 'USD', checkoutMode: getPayPalMode(),
      checkoutPlanSnapshot: { name: plan.name, duration: plan.duration, maxProperties: plan.maxProperties, priceUnit: plan.priceUnit },
      checkoutCouponReserved: !!coupon && !!amount, checkoutNextCheckAt: amount ? now() : null
    }, include });
    if (!amount) await tx.user.update({ where: { id: userId }, data: { role: 'OWNER' } });
    return sub;
  });
}

function checkoutResponse(sub) {
  if (!sub) return null;
  return { id: sub.id, planId: sub.planId, planName: sub.checkoutPlanSnapshot?.name || sub.plan?.name, duration: sub.checkoutPlanSnapshot?.duration || sub.plan?.duration,
    couponCode: sub.coupon?.code || null, status: sub.status, amount: sub.checkoutAmountMinor == null ? sub.payment?.amount ?? null : sub.checkoutAmountMinor / 100,
    currency: sub.checkoutCurrency || sub.payment?.currency || 'USD', orderId: sub.payment?.paypalOrderId || null,
    paymentStatus: sub.payment?.status || null, reviewRequired: !!sub.checkoutReviewReason,
    canCancel: sub.status === 'PENDING' && !sub.checkoutCaptureStartedAt && (!!sub.payment || (!sub.checkoutStartedAt && sub.checkoutAmountMinor != null)) && !sub.checkoutReviewReason,
    canCancelWithoutOrder: sub.status === 'PENDING' && !sub.checkoutStartedAt && !sub.payment && sub.checkoutAmountMinor != null && !sub.checkoutReviewReason };
}
async function currentCheckout(userId) {
  return prisma.userSubscription.findFirst({ where: { userId, OR: [{ status: 'PENDING' }, { checkoutReviewReason: { not: null } }] }, orderBy: { createdAt: 'desc' }, include });
}

function returnUrls(sub, options) {
  // Canonical server-configured web origin only; preserve the established mobile deep-link scheme.
  const origin = getWebsiteBaseUrl();
  const q = new URLSearchParams({ plan: sub.planId, checkout: sub.id });
  const safeMobile = (v, path) => v === 'mgwr://payment/' + path ? v : null;
  return { return_url: safeMobile(options.returnUrl, 'success') || origin + '/pricing?' + q + '&paypal=success',
    cancel_url: safeMobile(options.cancelUrl, 'cancel') || origin + '/pricing?' + q + '&paypal=cancelled' };
}
async function readSavedOrder(sub, payment) {
  try { return await provider.get(payment.paypalOrderId); }
  catch (e) {
    if (e.providerStatus === 404) {
      // A missing provider order is not proof that money was never captured.
      // Preserve the local financial record, stop retries, and surface it to admin.
      await flagReview(sub.id, 'PAYPAL_ORDER_NOT_FOUND');
      throw Object.assign(error(409, 'PayPal cannot locate this saved order. Contact support with your checkout reference before paying again.'), { providerCode: 'PAYPAL_ORDER_NOT_FOUND' });
    }
    if (e.providerStatus === 403) {
      await flagReview(sub.id, 'PAYPAL_ORDER_ACCESS_DENIED');
      throw Object.assign(error(409, 'The saved order cannot be accessed with the configured PayPal account. Contact support before paying again.'), { providerCode: 'PAYPAL_ACCESS_DENIED' });
    }
    throw e;
  }
}
async function flagReview(subId, reason) {
  await prisma.userSubscription.updateMany({ where: { id: subId }, data: { checkoutReviewReason: reason, checkoutNextCheckAt: null } });
}
function ensureMode(sub) {
  if (sub.checkoutMode && sub.checkoutMode !== getPayPalMode()) throw error(409, 'Checkout belongs to another payment environment.');
}
async function prepareOrder(userId, subscriptionId, options) {
  return locked(userId, async tx => {
    const sub = await tx.userSubscription.findFirst({ where: { id: subscriptionId, userId }, include });
    if (!sub || sub.status !== 'PENDING') throw error(409, 'Checkout is not pending.');
    ensureMode(sub);
    if (sub.checkoutReviewReason) throw error(409, REVIEW);
    if (sub.payment) return sub;
    if (sub.checkoutAmountMinor == null || sub.checkoutAmountMinor <= 0) throw error(409, 'Legacy checkout requires review.');
    if (sub.checkoutRequestId) return sub;
    const payload = { intent: 'CAPTURE', purchase_units: [{ custom_id: sub.id,
      description: ('MyGetawayRental — ' + (sub.checkoutPlanSnapshot?.name || sub.plan.name)).slice(0, 120),
      amount: { currency_code: sub.checkoutCurrency, value: (sub.checkoutAmountMinor / 100).toFixed(2) } }],
      application_context: { brand_name: 'MyGetawayRental', user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING', ...returnUrls(sub, options) } };
    return tx.userSubscription.update({ where: { id: sub.id }, data: {
      checkoutRequestId: requestId('order', sub.id), checkoutRequestBody: payload, checkoutStartedAt: now(), checkoutNextCheckAt: now()
    }, include });
  });
}

async function ensureOrder(sub) {
  ensureMode(sub);
  if (sub.payment) return sub.payment;
  if (!sub.checkoutRequestId || !sub.checkoutRequestBody || !sub.checkoutStartedAt) throw error(409, 'Checkout is not initialized.');
  // PayPal normally retains idempotency keys for six hours. Never re-create after a conservative five-hour cutoff.
  if (Date.now() - sub.checkoutStartedAt.getTime() >= 5 * 3600000) {
    await flagReview(sub.id, 'ORDER_CREATE_UNCERTAIN');
    throw error(409, REVIEW);
  }
  const order = await provider.create(sub.checkoutRequestBody, sub.checkoutRequestId);
  if (!order.id) throw error(503, 'PayPal order reference unavailable.');
  return locked(sub.userId, async tx => {
    const current = await tx.userSubscription.findUnique({ where: { id: sub.id }, include });
    if (!current || current.status !== 'PENDING' || current.checkoutRequestId !== sub.checkoutRequestId) throw error(409, REVIEW);
    if (current.payment && current.payment.paypalOrderId !== order.id) throw error(409, REVIEW);
    return current.payment || tx.payment.create({ data: {
      paypalOrderId: order.id, amount: sub.checkoutAmountMinor / 100, currency: sub.checkoutCurrency,
      status: 'created', type: 'subscription', userId: sub.userId, subscriptionId: sub.id
    } });
  });
}

async function releaseCheckout(tx, sub) {
  if (sub.checkoutCouponReserved && sub.couponId) {
    await tx.coupon.updateMany({ where: { id: sub.couponId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
  }
  return tx.userSubscription.update({ where: { id: sub.id }, data: {
    status: 'CANCELLED', checkoutCouponReserved: false, checkoutNextCheckAt: null
  }, include });
}

async function cancelCheckout(userId, id) {
  // Unapproved orders use merchant-side capture only. Local cancellation and the capture claim share a user lock.
  const sub = await prisma.userSubscription.findFirst({ where: { id, userId }, include });
  if (!sub || sub.status !== 'PENDING') throw error(409, 'No pending checkout.');
  if (sub.checkoutReviewReason || (sub.checkoutAmountMinor == null && !sub.payment)) throw error(409, REVIEW);
  let safeOrder = false;
  let voided = false;
  if (sub.payment) {
    ensureMode(sub);
    const state = checkOrder(await readSavedOrder(sub, sub.payment), sub, sub.payment);
    voided = state.status === 'VOIDED' && !state.capture;
    safeOrder = !state.capture && (sub.checkoutAmountMinor == null ? voided : ['VOIDED','CREATED','SAVED','PAYER_ACTION_REQUIRED'].includes(state.status));
    if (!safeOrder) throw error(409, 'Existing PayPal order must be resolved before cancellation.');
  } else if (sub.checkoutStartedAt) throw error(409, 'Order creation is still being reconciled.');
  return locked(userId, async tx => {
    const fresh = await tx.userSubscription.findUnique({ where: { id }, include });
    if (!fresh || fresh.status !== 'PENDING' || fresh.checkoutReviewReason ||
        (fresh.checkoutCaptureStartedAt && !voided) ||
        (fresh.checkoutStartedAt && (!safeOrder || fresh.payment?.paypalOrderId !== sub.payment?.paypalOrderId)) ||
        fresh.payment?.status === 'paid') throw error(409, 'Checkout changed. Check its status.');
    if (fresh.payment) await tx.payment.update({ where: { id: fresh.payment.id }, data: { status: 'failed' } });
    return releaseCheckout(tx, fresh);
  });
}

async function activate(sub, payment, capture) {
  return locked(sub.userId, async tx => {
    const current = await tx.userSubscription.findUnique({ where: { id: sub.id }, include });
    const user = await tx.user.findUnique({ where: { id: sub.userId } });
    if (!current || !current.payment || current.payment.id !== payment.id) throw error(409, REVIEW);
    const other = await tx.userSubscription.findFirst({ where: { userId: sub.userId, status: 'ACTIVE', id: { not: sub.id } } });
    if (current.payment.status === 'refunded') throw error(409, REVIEW);
    if (!user?.isActive || user.role === 'ADMIN' || !['PENDING','ACTIVE'].includes(current.status) || other) {
      await tx.payment.update({ where: { id: payment.id }, data: { status: 'paid', paypalPaymentId: capture.id } });
      await tx.userSubscription.update({ where: { id: sub.id }, data: { checkoutReviewReason: 'CAPTURED_ENTITLEMENT_CONFLICT', checkoutNextCheckAt: null } });
      return null;
    }
    if (current.status === 'PENDING') {
      // Legacy coupon records were not reserved. Honour already captured money and flag capacity anomalies.
      if (current.checkoutAmountMinor == null && current.couponId) {
        const c = await tx.coupon.findUnique({ where: { id: current.couponId } });
        if (c && (c.maxUses == null || c.usedCount < c.maxUses)) await tx.coupon.update({ where: { id: c.id }, data: { usedCount: { increment: 1 } } });
      }
      await tx.userSubscription.update({ where: { id: sub.id }, data: { status: 'ACTIVE', checkoutCouponReserved: false, checkoutReviewReason: null, checkoutNextCheckAt: null } });
    }
    await tx.user.update({ where: { id: sub.userId }, data: { role: 'OWNER' } });
    return tx.payment.update({ where: { id: payment.id }, data: { status: 'paid', paypalPaymentId: capture.id }, include: { subscription: { include: { plan: true } } } });
  });
}

async function finalize(orderId, actorUserId, actorRole) {
  if (typeof orderId !== 'string' || !orderId) throw error(400, 'Payment reference required.');
  const payment = await prisma.payment.findUnique({ where: { paypalOrderId: orderId }, include: { subscription: { include } } });
  if (!payment?.subscription || payment.type !== 'subscription') throw error(404, 'Payment not found.');
  if (actorUserId && actorRole !== 'ADMIN' && payment.userId !== actorUserId) throw error(404, 'Payment not found.');
  const sub = payment.subscription;
  ensureMode(sub);
  if (payment.status === 'refunded') throw error(409, 'Payment refunded.');
  if (payment.status === 'paid' && sub.status === 'ACTIVE' && !sub.checkoutReviewReason) return payment;
  if (payment.status === 'paid' && sub.status === 'CANCELLED' && !sub.checkoutReviewReason) throw error(409, 'This historical subscription is no longer active.');
  let order = await readSavedOrder(sub, payment);
  let state;
  try { state = checkOrder(order, sub, payment); }
  catch (e) { await flagReview(sub.id, 'PROVIDER_ORDER_MISMATCH'); throw error(409, REVIEW); }
  if (state.status === 'APPROVED' && !state.capture) {
    if (sub.status !== 'PENDING' || sub.checkoutReviewReason) throw error(409, REVIEW);
    // Never retry an uncertain capture past PayPal's idempotency retention safety window.
    // A completed capture is still eligible for activation regardless of age.
    if (sub.checkoutCaptureStartedAt && Date.now() - sub.checkoutCaptureStartedAt.getTime() >= 5 * 3600000) {
      await flagReview(sub.id, 'CAPTURE_UNCERTAIN');
      throw error(409, REVIEW);
    }
    // Only capture an order after rechecking account and entitlement. Admin writes use the same lock.
    await locked(sub.userId, async tx => {
      const fresh = await tx.userSubscription.findUnique({ where: { id: sub.id }, include });
      const user = await tx.user.findUnique({ where: { id: sub.userId } });
      const other = await tx.userSubscription.findFirst({ where: { userId: sub.userId, status: 'ACTIVE' } });
      if (!fresh || fresh.status !== 'PENDING' || fresh.checkoutReviewReason || !user?.isActive || user.role === 'ADMIN' || other)
        throw error(409, REVIEW);
      if (fresh.checkoutCaptureStartedAt && Date.now() - fresh.checkoutCaptureStartedAt.getTime() >= 5 * 3600000) throw error(409, REVIEW);
      if (!fresh.checkoutCaptureStartedAt) await tx.userSubscription.update({ where: { id: sub.id }, data: { checkoutCaptureStartedAt: now() } });
    });
    try { await provider.capture(orderId, requestId('capture', orderId)); }
    catch { /* Capture outcome may be unknown. Always read provider status. */ }
    order = await readSavedOrder(sub, payment);
    try { state = checkOrder(order, sub, payment); }
    catch { await flagReview(sub.id, 'CAPTURE_MISMATCH'); throw error(409, REVIEW); }
  }
  if (state.capture?.status === 'COMPLETED' && state.status === 'COMPLETED') {
    const result = await activate(sub, payment, state.capture);
    if (!result) throw error(409, REVIEW);
    return result;
  }
  if (state.status === 'VOIDED' && !state.capture && sub.status === 'PENDING') {
    await cancelCheckout(sub.userId, sub.id);
    throw error(409, 'The previous order is voided. You can start a new checkout.');
  }
  if (['REFUNDED','PARTIALLY_REFUNDED','DECLINED','FAILED'].includes(state.capture?.status)) {
    await flagReview(sub.id, 'CAPTURE_' + state.capture.status);
    throw error(409, REVIEW);
  }
  throw error(409, 'Payment has not been confirmed. Do not pay again.');
}

async function createOrder(userId, id, options = {}) {
  if (typeof id !== 'string' || !id) throw error(400, 'Checkout reference required.');
  const sub = await prepareOrder(userId, id, options);
  const payment = await ensureOrder(sub);
  const order = await readSavedOrder(sub, payment);
  let state;
  try { state = checkOrder(order, sub, payment); } catch { await flagReview(sub.id, 'PROVIDER_ORDER_MISMATCH'); throw error(409, REVIEW); }
  if (state.approvalUrl && ['CREATED','SAVED','PAYER_ACTION_REQUIRED'].includes(state.status))
    return { orderId: payment.paypalOrderId, amount: payment.amount, currency: payment.currency, paymentId: payment.id, approvalUrl: state.approvalUrl, mode: getPayPalMode() };
  // Never create another order when the prior order is approved, captured, or unknown.
  return { orderId: payment.paypalOrderId, amount: payment.amount, currency: payment.currency, paymentId: payment.id, needsVerification: true, mode: getPayPalMode() };
}

async function expireUnstarted(id, userId) {
  return locked(userId, async tx => {
    const sub = await tx.userSubscription.findUnique({ where: { id }, include });
    if (sub?.status === 'PENDING' && sub.checkoutAmountMinor != null && !sub.checkoutStartedAt && !sub.payment &&
        !sub.checkoutReviewReason && Date.now() - sub.createdAt.getTime() >= 24 * 3600000)
      await releaseCheckout(tx, sub);
  });
}
module.exports = { locked, startCheckout, checkoutResponse, currentCheckout, cancelCheckout, ensureOrder, createOrder, finalize, flagReview, expireUnstarted };
