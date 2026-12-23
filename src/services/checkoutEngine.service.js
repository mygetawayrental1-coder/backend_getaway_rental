const prisma = require('../config/database');
const { getPayPalMode, getWebsiteBaseUrl, isPayPalConfigured } = require('../config/paypal');
const provider = require('./paypalOrders.service');
const { error, minor, quoteMinor, requestId, buildOrderPayload, checkOrder } = require('./checkoutPolicy');
const include = { plan: true, coupon: true, payment: true };
const billing=require('./billingPeriod.service');
const REVIEW = 'Payment needs review. Do not make another payment.';
const now = () => new Date();
const CHECKOUT_TTL_MS = 24 * 3600000;
const LOOKUP_REVIEW = ['PAYPAL_ORDER_NOT_FOUND','PAYPAL_ORDER_ACCESS_DENIED'];
const unpaid = p => !p || (['created','failed'].includes(p.status) && !p.paypalPaymentId);
const trackedUncaptured = sub => sub.checkoutAmountMinor != null && sub.checkoutMode === getPayPalMode() && !!sub.checkoutRequestId && !!sub.checkoutStartedAt && !sub.checkoutCaptureStartedAt && unpaid(sub.payment);
const invalidatedQuote=sub=>sub.status==='PENDING'&&(sub.billingCreditLossMinor||0)>0;
const invalidatedError=()=>Object.assign(error(409,'A refund changed the credit behind this saved quote. Cancel the old checkout and review a new quote.'),{providerCode:'SAVED_QUOTE_INVALIDATED'});
const reviewRecoverable = sub => !sub.checkoutReviewReason || LOOKUP_REVIEW.includes(sub.checkoutReviewReason);
// Explicit, per-order allowance for historical test fixtures only. Never available in live mode.
// This is a reset of a test checkout, not proof of an unpaid financial transaction.
const sandboxResetEligible = sub => getPayPalMode() === 'sandbox' &&
  process.env.PAYPAL_MODE === 'sandbox' && sub.status === 'PENDING' &&
  sub.checkoutAmountMinor == null && (!sub.checkoutMode || sub.checkoutMode === 'sandbox') &&
  sub.checkoutReviewReason === 'PAYPAL_ORDER_NOT_FOUND' && !!sub.payment &&
  unpaid(sub.payment) && !sub.checkoutCaptureStartedAt &&
  String(process.env.PAYPAL_SANDBOX_RESET_CHECKOUT_IDS || '').split(',').map(s=>s.trim())
    .includes(sub.id+':'+sub.payment.paypalOrderId);
const closedError = () => Object.assign(error(409, 'Your old checkout has been closed. You can choose a plan and start a new checkout.'), { providerCode:'CHECKOUT_CLOSED' });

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

async function startCheckout(userId, { planId, couponId, couponCode, code, expectedAmountMinor, billingAction, sourceSubscriptionId, acceptLegacyReplacement, expectedCreditMinor, quoteId }) {
  if (typeof planId !== 'string' || !planId) throw error(400, 'Select a plan.');
  if(billingAction!==undefined&&!['REPLACE','RENEW'].includes(billingAction))throw error(400,'Unsupported billing action.');
  if(billingAction&&!billing.enabled())throw error(503,'Subscription changes are not enabled yet.');
  const old = await currentCheckout(userId);
  if (old?.status === 'PENDING' && Date.now()-old.createdAt.getTime() >= CHECKOUT_TTL_MS) await expireCheckout(old.id, userId);
  return locked(userId, async tx => {
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user?.isActive || user.role === 'ADMIN') throw error(403, 'Customer account required.');
    await require('./recurringBilling.service').assertNoBlockingAgreement(tx,userId);
    // Expire dated benefits before deciding whether a new purchase is allowed.
    if (billing.enabled()) await require('./subscriptionLifecycle.service').expireInTransaction(tx,userId,now());
    const existing = await tx.userSubscription.findFirst({ where: { userId, status: 'ACTIVE' }, include, orderBy:[{endDate:'desc'},{createdAt:'desc'}] });
    const replacing=billing.enabled() && billingAction==='REPLACE';
    const renewing=billing.enabled() && billingAction==='RENEW';
    if(renewing&&existing){
      if(sourceSubscriptionId&&existing.id!==sourceSubscriptionId)throw error(409,'The original plan changed. Refresh pricing.');
      if(existing.planId!==planId)throw error(409,'Renewal must use your current plan. Review a plan change instead.');
      if(!['PREPAID','MANUAL'].includes(existing.billingModel))throw error(409,existing.billingModel==='RECURRING'?'Automatic renewal is already managed by your recurring agreement.':'Historical plans require an explicit migration before renewal.');
      if(existing.billingNextPlanId)throw error(409,'Clear the scheduled plan change before renewing this plan.');
    }
    if (existing && !renewing && (!replacing || existing.id!==sourceSubscriptionId)) throw error(409, 'You already have an active subscription. Review a plan change first.');
    if(replacing && !existing)throw error(409,'The original plan changed. Refresh pricing.');
    const unresolved = await tx.userSubscription.findFirst({ where: { userId, checkoutReviewReason: { not: null } } });
    if (unresolved) throw error(409, REVIEW);
    const pending = await tx.userSubscription.findFirst({ where: { userId, status: 'PENDING' }, include });
    const couponInput = String(couponCode || code || '').trim();
    if (pending) {
      if (pending.checkoutReviewReason) throw error(409, REVIEW);
      if(invalidatedQuote(pending))throw invalidatedError();
      if (pending.planId === planId && ((replacing||renewing) ? pending.billingReplacesId===(sourceSubscriptionId||existing?.id||pending.billingReplacesId) : !pending.billingReplacesId) && (couponId ? pending.couponId === couponId : couponInput ?
        pending.coupon?.code.toUpperCase() === couponInput.toUpperCase() : !pending.couponId)) {
        if(expectedAmountMinor!==undefined&&expectedAmountMinor!==pending.checkoutAmountMinor)throw Object.assign(error(409,'The saved checkout has a different confirmed price. Review the saved quote before continuing.'),{providerCode:'SAVED_QUOTE_CHANGED'});
        return pending;
      }
      throw error(409, 'Resume or safely cancel the existing checkout before changing plans.');
    }
    // All unresolved financial records were checked before pending checkout reuse.
    const plan = await tx.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!plan || plan.status !== 'Active') throw error(404, 'This plan is no longer available.');
    if (plan.duration==='Custom' || !(plan.price>0)) throw error(404, 'This plan is no longer available.');
    let coupon = null;
    if (couponId || couponInput) {
      coupon = couponId ? await tx.coupon.findUnique({ where: { id: couponId } }) :
        await tx.coupon.findFirst({ where: { code: { equals: couponInput, mode: 'insensitive' } } });
      if (!coupon || !coupon.isActive || (coupon.expiresAt && coupon.expiresAt <= now()) ||
          (coupon.planId && coupon.planId !== planId) || (coupon.maxUses != null && coupon.usedCount >= coupon.maxUses))
        throw error(400, 'Coupon is not available for this plan.');
    }
    let change=null;
    if(renewing&&existing){
      if(coupon)throw error(400,'Coupons cannot be combined with a renewal extension.');
      if(quoteId)change=billing.confirmQuote(existing,plan,quoteId,now());
      else change=billing.executableQuote(existing,plan,now());
      if(change.action!=='RENEW')throw error(409,'This plan change cannot be renewed.');
      if(!Number.isInteger(expectedAmountMinor))throw error(400,'Confirm the payable amount.');
    }
    if(replacing){
      if(coupon)throw error(400,'Coupons cannot be combined with plan-change credits.');
      if(existing.billingCancelAt || existing.billingNextPlanId)throw error(409,'Clear the scheduled change before replacing this plan.');
      change=billing.confirmQuote(existing,plan,quoteId,now());
      if(change.action!=='REPLACE')throw error(409,'Schedule this downgrade for the end of the paid period.');
      if(change.requiresLegacyConsent && acceptLegacyReplacement!==true)throw error(400,'Confirm replacement of your historical plan benefits.');
      if(!Number.isInteger(expectedCreditMinor)||expectedCreditMinor!==change.creditMinor)throw error(409,'Your plan-change credit changed. Refresh the quote.');
      if(!Number.isInteger(expectedAmountMinor))throw error(400,'Confirm the payable amount.');
    }
    const amount = change ? change.amountMinor : quoteMinor(plan, coupon);
    const dated=billing.enabled();
    const renewalStart=renewing&&existing?new Date(Math.max(now().getTime(),new Date(existing.endDate).getTime())):now();
    const terms=dated ? billing.newTerms(plan,change?change.priceMinor:amount,renewalStart) : null;
    if (expectedAmountMinor !== undefined && (!Number.isInteger(expectedAmountMinor) || expectedAmountMinor !== amount))
      throw error(409, 'The price has changed. Refresh pricing and confirm the updated amount.');
    if (amount && !isPayPalConfigured()) throw error(503, 'Payment service temporarily unavailable.');
    // Reserve coupon capacity before accepting payment. Release only after safe cancellation.
    if (coupon) await tx.coupon.update({ where: { id: coupon.id }, data: { usedCount: { increment: 1 } } });
    if(replacing||renewing&&existing) await tx.userSubscription.update({where:{id:existing.id},data:{billingQuote:require('@prisma/client').Prisma.DbNull,...(!amount?{status:'CANCELLED',billingEndedReason:renewing?'RENEWED':'REPLACED',billingCancelAt:null,billingNextPlanId:null}:{})}});
    const sub = await tx.userSubscription.create({ data: {
      userId, planId, couponId: coupon?.id, status: amount ? 'PENDING' : 'ACTIVE',
      ...(dated&&renewing&&existing?{startDate:terms.startDate}:{}),
      endDate: dated ? terms.endDate : new Date('9999-12-31T00:00:00.000Z'),
      ...(dated ? {billingIntent: replacing?'REPLACE':billingAction==='RENEW'?'RENEW':'PURCHASE',billingReplacesId:existing?.id||null,billingCreditMinor:change?.creditMinor||0,...(!amount?terms:{})} : {}),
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
    billingIntent:sub.billingIntent,billingReplacesId:sub.billingReplacesId,billingCreditMinor:sub.billingCreditMinor,
    couponCode: sub.coupon?.code || null, status: sub.status, amount: sub.checkoutAmountMinor == null ? sub.payment?.amount ?? null : sub.checkoutAmountMinor / 100,
    currency: sub.checkoutCurrency || sub.payment?.currency || 'USD', orderId: sub.payment?.paypalOrderId || null,
    paymentStatus: sub.payment?.status || null, reviewRequired: !!sub.checkoutReviewReason,
    reviewReason: sub.checkoutReviewReason || null,
    expiresAt: new Date(sub.createdAt.getTime() + CHECKOUT_TTL_MS),
    sandboxResetAvailable: sandboxResetEligible(sub),
    quoteInvalidated:invalidatedQuote(sub),
    canResume: sub.status === 'PENDING' && !invalidatedQuote(sub) && reviewRecoverable(sub) && (sub.checkoutAmountMinor != null || !!sub.payment),
    canCancel: (!sub.checkoutReviewReason || trackedUncaptured(sub) || sandboxResetEligible(sub)) && sub.status === 'PENDING' && unpaid(sub.payment) && reviewRecoverable(sub) && (!!sub.payment || (!sub.checkoutStartedAt && sub.checkoutAmountMinor != null)),
    canAdminClose: sub.status === 'PENDING' && unpaid(sub.payment) && !sub.checkoutCaptureStartedAt && sub.checkoutAmountMinor == null && sub.checkoutReviewReason === 'PAYPAL_ORDER_NOT_FOUND' && !!sub.payment,
    canCancelWithoutOrder: sub.status === 'PENDING' && !sub.checkoutStartedAt && !sub.payment && sub.checkoutAmountMinor != null && !sub.checkoutReviewReason };
}
async function currentCheckout(userId) {
  return (await prisma.userSubscription.findFirst({where:{userId,checkoutReviewReason:{not:null}},orderBy:{createdAt:'desc'},include}))||prisma.userSubscription.findFirst({where:{userId,status:'PENDING'},orderBy:{createdAt:'desc'},include});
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
      if (sub.status === 'CANCELLED' && unpaid(payment)) throw closedError();
      if (trackedUncaptured(sub)) {
        await closeUnpaid(sub, 'ORDER_MISSING_NO_CAPTURE_ATTEMPT');
        throw closedError();
      }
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
  await prisma.userSubscription.updateMany({ where: { id: subId, status: 'PENDING',OR:[{checkoutReviewReason:null},{checkoutReviewReason:{in:LOOKUP_REVIEW}}] }, data: { checkoutReviewReason: reason, checkoutNextCheckAt: null } });
}
function ensureMode(sub) {
  if (sub.checkoutMode && sub.checkoutMode !== getPayPalMode()) throw error(409, 'Checkout belongs to another payment environment.');
}
async function prepareOrder(userId, subscriptionId, options) {
  return locked(userId, async tx => {
    const sub = await tx.userSubscription.findFirst({ where: { id: subscriptionId, userId }, include });
    if (!sub || sub.status !== 'PENDING') throw error(409, 'Checkout is not pending.');
    ensureMode(sub);
    if (!reviewRecoverable(sub) || (sub.checkoutReviewReason && !sub.payment)) throw error(409, REVIEW);
    if(invalidatedQuote(sub))throw invalidatedError();
    if(await tx.userSubscription.findFirst({where:{userId,id:{not:sub.id},checkoutReviewReason:{not:null}}}))throw error(409,REVIEW);
    const user = await tx.user.findUnique({where:{id:userId}});
    if (!user?.isActive || user.role === 'ADMIN') throw error(403, 'An active customer account is required.');
    if (sub.payment) return sub;
    if (sub.checkoutAmountMinor == null || sub.checkoutAmountMinor <= 0) throw error(409, 'Legacy checkout requires review.');
    if (sub.checkoutRequestId) return sub;
    const payload = buildOrderPayload(sub, returnUrls(sub, options));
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

async function releaseCheckout(tx, sub, resolution = 'CUSTOMER_CANCELLED_UNPAID', actorId = sub.userId, note = null) {
  if (sub.checkoutCouponReserved && sub.couponId) {
    await tx.coupon.updateMany({ where: { id: sub.couponId, usedCount: { gt: 0 } }, data: { usedCount: { decrement: 1 } } });
  }
  return tx.userSubscription.update({ where: { id: sub.id }, data: {
    status: 'CANCELLED', checkoutCouponReserved: false, checkoutNextCheckAt: null, checkoutReviewReason:null,
    checkoutResolvedAt: now(), checkoutResolution: resolution, checkoutResolvedBy: actorId, checkoutResolutionNote:note
  }, include });
}

async function closeUnpaid(sub, reason, {voided=false, invalidatedApproved=false, adminId, note, noCaptureProof=false} = {}) {
  return locked(sub.userId, async tx => {
    const fresh = await tx.userSubscription.findUnique({ where: { id: sub.id }, include });
    if (fresh?.status === 'CANCELLED' && unpaid(fresh.payment)) return fresh;
    if (!fresh || fresh.status !== 'PENDING' || !unpaid(fresh.payment) ||
        !reviewRecoverable(fresh) || fresh.payment?.paypalOrderId !== sub.payment?.paypalOrderId ||
        fresh.checkoutRequestId !== sub.checkoutRequestId ||
        (fresh.checkoutCaptureStartedAt && !voided) ||
        (!fresh.payment && fresh.checkoutStartedAt) ||
        (invalidatedApproved&&(!invalidatedQuote(fresh)||!trackedUncaptured(fresh))) ||
        (reason === 'ORDER_MISSING_NO_CAPTURE_ATTEMPT' && !trackedUncaptured(fresh)) ||
        (reason === 'SANDBOX_LEGACY_TEST_RESET' && !sandboxResetEligible(fresh)))
      throw error(409, 'Checkout changed or payment may have started. Check its status before paying again.');
    if (adminId && (!noCaptureProof || fresh.checkoutAmountMinor != null || fresh.checkoutReviewReason !== 'PAYPAL_ORDER_NOT_FOUND'))
      throw error(409, 'This checkout requires a different reconciliation procedure.');
    // Keep the original provider/local payment status for an unverified test reset.
    if (fresh.payment && reason !== 'SANDBOX_LEGACY_TEST_RESET') await tx.payment.update({ where: { id: fresh.payment.id }, data: { status: 'failed' } });
    return releaseCheckout(tx, fresh, reason, adminId || fresh.userId, note || null);
  });
}

async function cancelCheckout(userId, id, expiration = false) {
  const sub = await prisma.userSubscription.findFirst({ where: { id, userId }, include });
  if (!sub) throw error(404, 'Checkout not found.');
  if (sub.status === 'CANCELLED' && unpaid(sub.payment)) return sub;
  if (sub.status !== 'PENDING' || !unpaid(sub.payment) || !reviewRecoverable(sub)) throw error(409, REVIEW);
  let voided = false,invalidatedApproved=false;
  if (sub.payment) {
    ensureMode(sub);
    let order;
    try { order = await provider.get(sub.payment.paypalOrderId); }
    catch (e) {
      if (e.providerStatus === 404 && trackedUncaptured(sub)) return closeUnpaid(sub, 'ORDER_MISSING_NO_CAPTURE_ATTEMPT');
      if (e.providerStatus === 404 && sandboxResetEligible(sub)) return closeUnpaid(sub,'SANDBOX_LEGACY_TEST_RESET',{note:'Explicitly allowlisted test checkout reset after Sandbox order lookup returned 404. Historical capture status not established; original payment record retained.'});
      if (e.providerStatus === 404) {
        await flagReview(sub.id,'PAYPAL_ORDER_NOT_FOUND');
        throw Object.assign(error(409,'PayPal could not find this older payment. We need to confirm whether you were charged before closing it. Please contact support with your checkout reference.'),{providerCode:'PAYPAL_ORDER_NOT_FOUND'});
      }
      throw e;
    }
    let state;
    try { state = checkOrder(order, sub, sub.payment); }
    catch { await flagReview(sub.id,'PROVIDER_ORDER_MISMATCH'); throw error(409,REVIEW); }
    voided = state.status === 'VOIDED' && !state.capture;
    invalidatedApproved=invalidatedQuote(sub)&&trackedUncaptured(sub)&&state.status==='APPROVED'&&!state.capture;
    if (!voided && !invalidatedApproved && (state.capture || !['CREATED','SAVED','PAYER_ACTION_REQUIRED'].includes(state.status) || sub.checkoutCaptureStartedAt))
      throw Object.assign(error(409,'PayPal approval or payment is in progress. Check payment status before cancelling.'),{providerCode:'PAYMENT_IN_PROGRESS'});
    // Legacy unapproved orders are cancellable after an authoritative provider lookup.
    // The same lock used by capture prevents any later merchant capture.
  } else if (sub.checkoutStartedAt || sub.checkoutAmountMinor == null) throw error(409, 'The older checkout is still being reconciled.');
  return closeUnpaid(sub, expiration ? 'CHECKOUT_EXPIRED_UNPAID' : 'CUSTOMER_CANCELLED_UNPAID', {voided,invalidatedApproved});
}

async function resolveLegacyCheckout(adminId, id, {confirmedNoCapture, note} = {}) {
  if (confirmedNoCapture !== true || typeof note !== 'string' || note.trim().length < 20 || note.length > 1000)
    throw error(400,'Confirm the merchant transaction-history check and provide a reconciliation note (20–1000 characters).');
  const admin = await prisma.user.findUnique({where:{id:adminId}});
  if (admin?.role !== 'ADMIN' || !admin.isActive) throw error(403,'Administrator access required.');
  const sub = await prisma.userSubscription.findUnique({where:{id},include});
  if (!sub || sub.status !== 'PENDING' || sub.checkoutAmountMinor != null || sub.checkoutReviewReason !== 'PAYPAL_ORDER_NOT_FOUND' ||
      !sub.payment || !unpaid(sub.payment) || sub.checkoutCaptureStartedAt) throw error(409,'This checkout is not eligible for manual unpaid-order resolution.');
  ensureMode(sub);
  // A 404 alone is insufficient for historical orders. Require merchant-history evidence,
  // and recheck the order immediately before taking the locked cancellation path.
  try { await provider.get(sub.payment.paypalOrderId); }
  catch(e) {
    if(e.providerStatus !== 404) throw e;
    return closeUnpaid(sub,'ADMIN_CONFIRMED_LEGACY_UNPAID',{adminId,note:note.trim(),noCaptureProof:true});
  }
  throw error(409,'PayPal can now locate the order. Use verification or normal cancellation instead.');
}

async function clearLookupReview(sub) {
  if (!LOOKUP_REVIEW.includes(sub.checkoutReviewReason)) return;
  await locked(sub.userId, async tx => {
    await tx.userSubscription.updateMany({where:{id:sub.id,status:'PENDING',checkoutReviewReason:sub.checkoutReviewReason},data:{checkoutReviewReason:null,checkoutNextCheckAt:now()}});
  });
}

async function activate(sub, payment, capture) {
  return locked(sub.userId, async tx => {
    const current = await tx.userSubscription.findUnique({ where: { id: sub.id }, include });
    const user = await tx.user.findUnique({ where: { id: sub.userId } });
    if (!current || !current.payment || current.payment.id !== payment.id) throw error(409, REVIEW);
    const other = await tx.userSubscription.findFirst({ where: { userId: sub.userId, status: 'ACTIVE', id: { not: sub.id } } });
    if(current.payment.status==='reversed')throw Object.assign(error(409,'Payment reversed.'),{providerCode:'PAYMENT_ALREADY_SETTLED'});
    if (current.payment.status === 'refunded') throw Object.assign(error(409,'Payment refunded.'),{providerCode:'PAYMENT_REFUNDED'});
    if(['PAYMENT_PARTIALLY_REFUNDED','PAYMENT_REVERSAL_REVIEW','REFUNDED_REPLACEMENT_CREDIT','PAYMENT_DISPUTE_REVIEW'].includes(current.checkoutReviewReason)){
      // A completed capture cannot erase a financial exception or reactivate a disputed term.
      await tx.payment.update({where:{id:payment.id},data:{status:'paid',paypalPaymentId:capture.id}});
      return null;
    }
    if(current.payment.status==='paid'&&current.payment.paypalPaymentId===capture.id&&!current.checkoutReviewReason){
      if(billing.isCurrent(current))return current.payment;
      if(['CANCELLED','EXPIRED'].includes(current.status)||current.status==='ACTIVE')throw Object.assign(error(409,'This payment was already processed.'),{providerCode:'PAYMENT_ALREADY_SETTLED'});
    }
    const validReplacement=current.billingReplacesId && other?.id===current.billingReplacesId;
    const previous=current.billingReplacesId ? await tx.userSubscription.findUnique({where:{id:current.billingReplacesId}}) : null;
    const invalidReplacement=invalidatedQuote(current)||current.billingReplacesId && (!previous || previous.userId!==current.userId || !['ACTIVE','EXPIRED'].includes(previous.status) || (other&&!validReplacement));
    if (!user?.isActive || user.role === 'ADMIN' || !['PENDING','ACTIVE'].includes(current.status) || (other&&!validReplacement) || (current.status==='PENDING'&&invalidReplacement)) {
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
      const renewStart=current.billingIntent==='RENEW'&&previous?new Date(Math.max(now().getTime(),new Date(previous.endDate).getTime())):now();
      const terms=current.billingIntent ? billing.newTerms({duration:current.checkoutPlanSnapshot?.duration}, current.checkoutAmountMinor+(current.billingCreditMinor||0),renewStart) : {};
      if(validReplacement)await tx.userSubscription.update({where:{id:other.id},data:{status:'CANCELLED',billingEndedReason:current.billingIntent==='RENEW'?'RENEWED':'REPLACED',billingCancelAt:null,billingNextPlanId:null}});
      await tx.userSubscription.update({ where: { id: sub.id }, data: { ...terms,status: 'ACTIVE', checkoutCouponReserved: false, checkoutReviewReason: null, checkoutNextCheckAt: null } });
    }
    await tx.user.update({ where: { id: sub.userId }, data: { role: 'OWNER' } });
    await require('./propertyEntitlements.service').reconcileListingLimit(tx,sub.userId).catch(()=>null);
    return tx.payment.update({ where: { id: payment.id }, data: { status: 'paid', paypalPaymentId: capture.id }, include: { subscription: { include: { plan: true } } } });
  });
}

async function finalize(orderId, actorUserId, actorRole, {allowCapture=true}={}) {
  if (typeof orderId !== 'string' || !orderId) throw error(400, 'Payment reference required.');
  const payment = await prisma.payment.findUnique({ where: { paypalOrderId: orderId }, include: { subscription: { include } } });
  if (!payment?.subscription || payment.type !== 'subscription') throw error(404, 'Payment not found.');
  if (actorUserId && actorRole !== 'ADMIN' && payment.userId !== actorUserId) throw error(404, 'Payment not found.');
  const sub = payment.subscription;
  ensureMode(sub);
  if(payment.status==='reversed')throw Object.assign(error(409,'Payment reversed.'),{providerCode:'PAYMENT_ALREADY_SETTLED'});
  if (payment.status === 'refunded') throw Object.assign(error(409, 'Payment refunded.'),{providerCode:'PAYMENT_REFUNDED'});
  if (payment.status === 'paid' && billing.isCurrent(sub) && !sub.checkoutReviewReason) return payment;
  if (payment.status === 'paid' && (['CANCELLED','EXPIRED'].includes(sub.status)||(sub.status==='ACTIVE'&&!billing.isCurrent(sub))) && !sub.checkoutReviewReason) throw Object.assign(error(409, 'This payment was already processed. Its original subscription is no longer active.'),{providerCode:'PAYMENT_ALREADY_SETTLED'});
  let order = await readSavedOrder(sub, payment);
  let state;
  try { state = checkOrder(order, sub, payment); }
  catch (e) { await flagReview(sub.id, 'PROVIDER_ORDER_MISMATCH'); throw error(409, REVIEW); }
  if (sub.status === 'PENDING' && LOOKUP_REVIEW.includes(sub.checkoutReviewReason)) {
    await clearLookupReview(sub);
    sub.checkoutReviewReason = null;
  }
  if (state.status === 'APPROVED' && !state.capture && allowCapture) {
    if(invalidatedQuote(sub))throw invalidatedError();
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
      if(fresh&&invalidatedQuote(fresh))throw invalidatedError();
      const unresolved=await tx.userSubscription.findFirst({where:{userId:sub.userId,id:{not:sub.id},checkoutReviewReason:{not:null}}});
      if(unresolved)throw error(409,REVIEW);
      const source=fresh?.billingReplacesId ? await tx.userSubscription.findUnique({where:{id:fresh.billingReplacesId}}):null;
      const replacementValid=fresh?.billingReplacesId && source?.userId===sub.userId && ['ACTIVE','EXPIRED'].includes(source.status) && (!other || other.id===source.id);
      if (!fresh || fresh.status !== 'PENDING' || fresh.checkoutReviewReason || !user?.isActive || user.role === 'ADMIN' || (other&&!replacementValid) || (fresh.billingReplacesId&&!replacementValid))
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
  if (sub.status === 'CANCELLED' && !state.capture && unpaid(payment)) throw closedError();
  if (state.status === 'VOIDED' && !state.capture && sub.status === 'PENDING') {
    await closeUnpaid(sub, 'PAYPAL_ORDER_VOIDED', {voided:true});
    throw Object.assign(error(409, 'The previous order is voided. You can start a new checkout.'), { providerCode: 'PAYPAL_ORDER_VOIDED' });
  }
  if (['DECLINED','FAILED'].includes(state.capture?.status)) {
    // Definite failure: no money captured, no activation. Close the unpaid
    // checkout so the customer can retry; any current paid term (renewal)
    // is untouched and keeps access until its paid end date.
    await locked(sub.userId,async tx=>{
      const fresh=await tx.userSubscription.findUnique({where:{id:sub.id},include});
      if(!fresh||fresh.status!=='PENDING')return;
      if(fresh.payment)await tx.payment.update({where:{id:fresh.payment.id},data:{status:'failed'}});
      if(fresh.checkoutCouponReserved&&fresh.couponId)await tx.coupon.updateMany({where:{id:fresh.couponId,usedCount:{gt:0}},data:{usedCount:{decrement:1}}});
      await tx.userSubscription.update({where:{id:sub.id},data:{status:'CANCELLED',billingEndedReason:'PAYMENT_FAILED',checkoutCouponReserved:false,checkoutReviewReason:null,checkoutNextCheckAt:null,checkoutResolvedAt:now(),checkoutResolution:'PAYMENT_FAILED',checkoutResolvedBy:sub.userId}});
    });
    throw Object.assign(error(402,'Your payment failed and no plan was activated. Please check your payment method and try again.'),{providerCode:'PAYMENT_FAILED'});
  }
  if (['REFUNDED','PARTIALLY_REFUNDED'].includes(state.capture?.status)) {
    await flagReview(sub.id, 'CAPTURE_' + state.capture.status);
    throw error(409, REVIEW);
  }
  throw Object.assign(error(409, 'Payment has not been confirmed. Resume the saved checkout if you have not yet paid.'), { providerCode: 'PAYMENT_NOT_CONFIRMED' });
}

// Reconcile externally initiated refunds without ever calling a capture or refund endpoint.
async function reconcileRefund(orderId,eventType,eventId){
  const payment=await prisma.payment.findUnique({where:{paypalOrderId:orderId},include:{subscription:{include}}});
  if(!payment?.subscription||payment.type!=='subscription')throw error(404,'Payment not found.');
  const sub=payment.subscription;
  ensureMode(sub);
  const remote=await provider.get(orderId);
  const state=checkOrder(remote,sub,payment);
  if(!state.capture)throw error(409,'Capture reference not yet available.');
  const capture=state.capture;
  if(payment.paypalPaymentId&&payment.paypalPaymentId!==capture.id)throw error(409,'Capture identity mismatch.');
  const full=capture.status==='REFUNDED';
  const partial=capture.status==='PARTIALLY_REFUNDED';
  const reversed=eventType==='PAYMENT.CAPTURE.REVERSED';
  if(!full&&!partial&&!reversed)throw error(409,'Refund not yet confirmed by PayPal.');
  return locked(sub.userId,async tx=>{
    const fresh=await tx.userSubscription.findUnique({where:{id:sub.id},include});
    if(!fresh?.payment||fresh.payment.id!==payment.id||(fresh.payment.paypalPaymentId&&fresh.payment.paypalPaymentId!==capture.id))throw error(409,REVIEW);
    if(eventId){
      const target='checkout:'+sub.id;
      const done=await tx.paymentReconciliation.findFirst({where:{target,mode:getPayPalMode(),eventIds:{has:eventId}}});if(done)return {status:'reconciled'};
      await tx.payPalWebhookEvent.updateMany({where:{id:eventId,NOT:{reviewTargets:{has:target}}},data:{reviewTargets:{push:target}}});
    }
    if(['refunded','reversed'].includes(fresh.payment.status))return {status:fresh.payment.status};
    if(!full){
      await tx.userSubscription.update({where:{id:sub.id},data:{checkoutReviewReason:fresh.checkoutReviewReason==='PAYMENT_DISPUTE_REVIEW'?'PAYMENT_DISPUTE_REVIEW':partial?'PAYMENT_PARTIALLY_REFUNDED':'PAYMENT_REVERSAL_REVIEW',checkoutNextCheckAt:null}});
      return {status:'review'};
    }
    await tx.payment.update({where:{id:payment.id},data:{status:'refunded',paypalPaymentId:capture.id,retainedMinor:0}});
    // A refund of a previous term may invalidate credit carried into a newer term;
    // never revoke unrelated paid access without a separate reconciliation.
    const successor=await tx.userSubscription.findFirst({where:{userId:sub.userId,billingReplacesId:sub.id,billingCreditMinor:{gt:0}}});
    if(fresh.checkoutCouponReserved&&fresh.couponId)await tx.coupon.updateMany({where:{id:fresh.couponId,usedCount:{gt:0}},data:{usedCount:{decrement:1}}});
    await tx.userSubscription.update({where:{id:sub.id},data:{
      ...(['ACTIVE','PENDING'].includes(fresh.status)?{status:'CANCELLED',billingEndedReason:'PAYMENT_REFUNDED'}:{}),
      checkoutCouponReserved:false,checkoutReviewReason:fresh.checkoutReviewReason==='PAYMENT_DISPUTE_REVIEW'?'PAYMENT_DISPUTE_REVIEW':successor?'REFUNDED_REPLACEMENT_CREDIT':null,checkoutNextCheckAt:null,
      checkoutResolvedAt:now(),checkoutResolution:'PROVIDER_CONFIRMED_REFUND'
    }});
    const active=await tx.userSubscription.findFirst({where:{userId:sub.userId,...billing.activeWhere()}});
    await tx.user.updateMany({where:{id:sub.userId,role:{not:'ADMIN'}},data:{role:active?'OWNER':'END_USER'}});
    return {status:'refunded'};
  });
}

async function createOrder(userId, id, options = {}) {
  if (typeof id !== 'string' || !id) throw error(400, 'Checkout reference required.');
  const sub = await prepareOrder(userId, id, options);
  const payment = await ensureOrder(sub);
  const order = await readSavedOrder(sub, payment);
  let state;
  try { state = checkOrder(order, sub, payment); } catch { await flagReview(sub.id, 'PROVIDER_ORDER_MISMATCH'); throw error(409, REVIEW); }
  if (state.status === 'VOIDED' && !state.capture) {
    await closeUnpaid(sub,'PAYPAL_ORDER_VOIDED',{voided:true}); throw closedError();
  }
  if (state.approvalUrl && ['CREATED','SAVED','PAYER_ACTION_REQUIRED'].includes(state.status) && !state.capture && !sub.checkoutCaptureStartedAt) {
    await clearLookupReview(sub);
    const fresh = await prisma.userSubscription.findUnique({where:{id:sub.id},include});
    if (fresh?.status !== 'PENDING' || fresh.checkoutReviewReason || fresh.checkoutCaptureStartedAt) throw error(409,'Checkout changed. Check its status.');
    return { orderId: payment.paypalOrderId, amount: payment.amount, currency: payment.currency, paymentId: payment.id, approvalUrl: state.approvalUrl, mode: getPayPalMode() };
  }
  // Never create another order when the prior order is approved, captured, or unknown.
  return { orderId: payment.paypalOrderId, amount: payment.amount, currency: payment.currency, paymentId: payment.id, needsVerification: true, mode: getPayPalMode() };
}

async function expireCheckout(id, userId) {
  const sub = await prisma.userSubscription.findFirst({where:{id,userId},include});
  if (!sub || sub.status !== 'PENDING' || Date.now()-sub.createdAt.getTime() < CHECKOUT_TTL_MS || !unpaid(sub.payment) ||
      !reviewRecoverable(sub) || (!sub.payment && (sub.checkoutStartedAt || sub.checkoutAmountMinor == null))) return;
  try { await cancelCheckout(userId,id,true); }
  catch(e) { if (e.status !== 409 && e.status !== 503) console.warn('[checkout-expiry]',e.code||e.name); }
}
module.exports = { locked, startCheckout, checkoutResponse, currentCheckout, cancelCheckout, ensureOrder, createOrder, finalize, flagReview, expireCheckout, expireUnstarted:expireCheckout, resolveLegacyCheckout,reconcileRefund };

