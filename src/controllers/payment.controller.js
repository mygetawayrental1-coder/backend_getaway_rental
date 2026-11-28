const prisma = require('../config/database');
const { Prisma } = require('@prisma/client');
const { createHash } = require('node:crypto');
const {
  client: paypalClient,
  isPayPalConfigured,
  getPayPalMode,
  getWebsiteBaseUrl,
} = require('../config/paypal');
const { OrdersController } = require('@paypal/paypal-server-sdk');
const { getPagination, formatPaginatedResponse } = require('../utils/helpers');
const { reconcileUserRole } = require('../services/subscriptionAccess.service');
const { applyCoupon } = require('./coupon.controller');

function allowedWebOrigin(origin) {
  if (!origin || typeof origin !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.hostname.endsWith('.vercel.app') || parsed.hostname.endsWith('.up.railway.app')) return null;
  if (parsed.hostname === 'mygetawayrental.com') return 'https://www.mygetawayrental.com';
  const list = `${process.env.WEBSITE_URL || ''},${process.env.FRONTEND_URL || ''}`;
  const ok = list.split(',').some((entry) => {
    const raw = entry.trim();
    if (!raw.startsWith('http')) return false;
    try {
      return new URL(raw).origin === parsed.origin;
    } catch {
      return false;
    }
  });
  return ok ? parsed.origin : null;
}

function safeReturnPath(returnPath) {
  const raw = String(returnPath || '/pricing?paypal=success');
  if (!raw.startsWith('/') || raw.startsWith('//')) {
    return '/pricing?paypal=success';
  }
  return raw;
}

// Allow deep-link URLs from the mobile app (e.g. mgwr://payment/success)
function safeAppReturnUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  // Only allow custom scheme URLs — never arbitrary http(s) to prevent open-redirect
  if (/^[a-z][a-z0-9+\-.]*:\/\//i.test(trimmed) && !trimmed.startsWith('http')) {
    return trimmed;
  }
  return null;
}

function capturedAmount(captureData) {
  const raw =
    captureData?.purchaseUnits?.[0]?.payments?.captures?.[0]?.amount?.value ??
    captureData?.purchaseUnits?.[0]?.amount?.value;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function expectedSubscriptionAmount(sub) {
  let expected =
    sub.plan.specialPrice != null && sub.plan.specialPrice > 0
      ? sub.plan.specialPrice
      : sub.plan.price;
  if (sub.coupon && sub.coupon.isActive) {
    if (sub.coupon.discountType === 'PERCENT') {
      expected = expected * (1 - sub.coupon.discountValue / 100);
    } else if (sub.coupon.discountType === 'FIXED') {
      expected = Math.max(0, expected - sub.coupon.discountValue);
    }
  }
  return Math.round(expected * 100) / 100;
}

async function createPayPalOrderForSubscription({ userId, subscriptionId, returnPath, returnOrigin, returnUrl: returnUrlOverride, cancelUrl: cancelUrlOverride }) {
  if (!isPayPalConfigured()) {
    const err = new Error('Payment service not configured.');
    err.status = 503;
    throw err;
  }

  const owned = await prisma.userSubscription.findFirst({
    where: { id: subscriptionId, userId, status: 'PENDING' },
    include: { plan: true, coupon: true },
  });
  if (!owned) {
    const err = new Error('Invalid or expired checkout. Start subscribe again.');
    err.status = 403;
    throw err;
  }

  const existing = await prisma.payment.findUnique({ where: { subscriptionId } });
  if (existing) {
    if (existing.status === 'paid') {
      const err = new Error('Payment already received. Check your payment status.');
      err.status = 409;
      throw err;
    }
    const orders = new OrdersController(paypalClient);
    const { result: prior } = await orders.getOrder({ id: existing.paypalOrderId });
    if (prior.status === 'CREATED' || prior.status === 'PAYER_ACTION_REQUIRED' || prior.status === 'SAVED') {
      return { orderId: prior.id, amount: existing.amount, currency: existing.currency, paymentId: existing.id,
        approvalUrl: prior.links?.find((link) => ['approve', 'payer-action'].includes(link.rel))?.href, mode: getPayPalMode() };
    }
    const err = new Error('A previous payment needs verification before another checkout can start.');
    err.status = 409;
    throw err;
  }
  const chargeAmount = expectedSubscriptionAmount(owned);
  if (chargeAmount <= 0) {
    const err = new Error('No payment required for this subscription.');
    err.status = 400;
    throw err;
  }

  const website = allowedWebOrigin(returnOrigin) || getWebsiteBaseUrl();
  // Mobile app passes deep-link returnUrl (e.g. mgwr://payment/success)
  // Web passes returnPath which we append to the site the user was signed in on
  const returnUrl =
    safeAppReturnUrl(returnUrlOverride) ??
    `${website}${safeReturnPath(returnPath)}`;
  const cancelUrl =
    safeAppReturnUrl(cancelUrlOverride) ??
    `${website}/pricing?paypal=cancelled`;

  const ordersController = new OrdersController(paypalClient);
  const orderPayload = {
    body: {
      intent: 'CAPTURE',
      purchaseUnits: [
        {
          amount: {
            currencyCode: 'USD',
            value: chargeAmount.toFixed(2),
          },
          description: `MyGetawayRental — ${owned.plan.name}`,
          customId: subscriptionId,
        },
      ],
      applicationContext: {
        brandName: 'MyGetawayRental',
        landingPage: 'NO_PREFERENCE',
        userAction: 'PAY_NOW',
        returnUrl,
        cancelUrl,
      },
    },
    prefer: 'return=representation',
    paypalRequestId: createHash('sha256').update('subscription-order:' + subscriptionId).digest('hex').slice(0, 38),
  };

  const { result: order } = await ordersController.createOrder(orderPayload);

  const payment = await prisma.payment.upsert({
    where: { subscriptionId },
    update: {},
    create: {
      paypalOrderId: order.id,
      amount: chargeAmount,
      currency: 'USD',
      status: 'created',
      type: 'subscription',
      userId,
      subscriptionId,
    },
  });

  if (payment.paypalOrderId !== order.id) {
    const err = new Error('Another checkout already exists. Resume that checkout.');
    err.status = 409;
    throw err;
  }
  return {
    orderId: order.id,
    amount: chargeAmount,
    currency: 'USD',
    paymentId: payment.id,
    approvalUrl: order.links?.find((link) => link.rel === 'approve')?.href,
    mode: getPayPalMode(),
  };
}

const createOrder = async (req, res) => {
  try {
    if (!isPayPalConfigured()) {
      return res.status(503).json({
        success: false,
        message: 'Payment service not configured. Please contact administrator.',
      });
    }

    const { subscriptionId, returnPath, returnOrigin, returnUrl, cancelUrl } = req.body;
    const userId = req.user.id;

    if (!subscriptionId) {
      return res.status(400).json({
        success: false,
        message: 'A subscription is required to start checkout.',
      });
    }

    const paypal = await createPayPalOrderForSubscription({
      userId,
      subscriptionId,
      returnPath,
      returnOrigin,
      returnUrl,
      cancelUrl,
    });
    return res.json({ success: true, data: paypal });
  } catch (error) {
    console.error('Create PayPal order error:', error?.result || error);
    const details = Array.isArray(error?.result?.details) ? error.result.details : [];
    const detailText = details.map((d) => d.description || d.issue).filter(Boolean).join(' ');
    const status = error.statusCode || error.status || 500;
    res.status(status >= 400 && status < 600 ? status : 500).json({
      success: false,
      message: detailText || error.message || 'Failed to create payment order.',
    });
  }
};

// Commit local payment and entitlement changes together; provider capture is external.
async function persistVerifiedCapture(paymentId, captureId) {
  return prisma.$transaction(async (tx) => {
    const current = await tx.payment.findUnique({ where: { id: paymentId }, include: { subscription: true } });
    if (!current) throw new Error('Payment record disappeared.');
    const sub = current.subscription;
    if (!sub || !['PENDING', 'ACTIVE'].includes(sub.status)) {
      await tx.payment.update({ where: { id: paymentId }, data: { status: 'paid', paypalPaymentId: captureId || current.paypalPaymentId } });
      return { requiresReview: true };
    }
    const other = await tx.userSubscription.findFirst({ where: { userId: current.userId, status: 'ACTIVE', id: { not: sub.id } } });
    if (other) {
      await tx.payment.update({ where: { id: paymentId }, data: { status: 'paid', paypalPaymentId: captureId || current.paypalPaymentId } });
      return { requiresReview: true };
    }
    if (sub.status === 'PENDING') {
      // Do not strand a verified paid customer when a legacy coupon was already exhausted.
      // Coupon exceptions remain visible in reconciliation logs.
      if (sub.couponId) {
        const coupon = await tx.coupon.findUnique({ where: { id: sub.couponId } });
        if (coupon && (coupon.maxUses == null || coupon.usedCount < coupon.maxUses)) {
          await tx.coupon.update({ where: { id: sub.couponId }, data: { usedCount: { increment: 1 } } });
        } else console.warn('[payments] coupon capacity requires review', paymentId);
      }
      await tx.userSubscription.update({ where: { id: sub.id }, data: { status: 'ACTIVE' } });
    }
    await tx.user.updateMany({ where: { id: current.userId, role: { not: 'ADMIN' } }, data: { role: 'OWNER' } });
    const payment = await tx.payment.update({
      where: { id: paymentId },
      data: { status: 'paid', paypalPaymentId: captureId || current.paypalPaymentId },
      include: { subscription: { include: { plan: true } }, user: { select: { id: true, email: true, firstName: true, lastName: true } } },
    });
    return { payment };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

async function finishVerifiedPayment(paymentId, captureId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await persistVerifiedCapture(paymentId, captureId);
      if (result.requiresReview) {
        const error = new Error('Payment received; subscription requires review. Do not pay again.');
        error.status = 409;
        throw error;
      }
      return result.payment;
    } catch (error) {
      if (error.code !== 'P2034' || attempt === 2) throw error;
    }
  }
}

async function finalizePayPalOrder(orderId, { actorUserId, actorRole } = {}) {
  const pending = await prisma.payment.findUnique({
    where: { paypalOrderId: orderId },
    include: { subscription: true },
  });
  if (!pending) {
    const err = new Error('Payment record not found for this order.');
    err.status = 404;
    throw err;
  }
  if (actorUserId && actorRole !== 'ADMIN' && pending.userId !== actorUserId) {
    const err = new Error('Access denied.');
    err.status = 403;
    throw err;
  }
  if (pending.status === 'paid') return finishVerifiedPayment(pending.id, pending.paypalPaymentId);

  const ordersController = new OrdersController(paypalClient);
  // Always read provider state first; never capture cancelled or superseded checkouts.
  let { result: captureData } = await ordersController.getOrder({ id: orderId });
  if (captureData.status !== 'COMPLETED') {
    if (pending.subscription?.status !== 'PENDING') {
      const err = new Error('Checkout is no longer eligible for capture.'); err.status = 409; throw err;
    }
    if (captureData.status !== 'APPROVED') {
      const err = new Error('Payment is not yet confirmed. Do not pay again until status is resolved.');
      err.status = 409; throw err;
    }
    try {
      const { result } = await ordersController.captureOrder({
        id: orderId, prefer: 'return=representation',
        paypalRequestId: createHash('sha256').update('capture:' + orderId).digest('hex').slice(0, 38),
      });
      captureData = result;
    } catch (error) {
      // A timeout can mean capture succeeded: read the authoritative provider state.
      const { result } = await ordersController.getOrder({ id: orderId });
      captureData = result;
      if (captureData.status !== 'COMPLETED') throw error;
    }
  }
  const capture = captureData.purchaseUnits?.[0]?.payments?.captures?.[0];
  if (captureData.status !== 'COMPLETED' || capture?.status !== 'COMPLETED') {
    const err = new Error('Payment is still processing. Do not pay again.');
    err.status = 409; throw err;
  }
  const paid = capturedAmount(captureData);
  const expected = Math.round(Number(pending.amount) * 100) / 100;
  if (paid == null || Math.round(paid * 100) !== Math.round(expected * 100) || capture.amount?.currencyCode !== pending.currency) {
    await prisma.payment.update({
      where: { paypalOrderId: orderId },
      data: { status: 'failed' },
    });
    const err = new Error('Paid amount did not match the plan price.');
    err.status = 400;
    throw err;
  }

  const captureId =
    captureData.purchaseUnits?.[0]?.payments?.captures?.[0]?.id;

  return finishVerifiedPayment(pending.id, captureId);
}

const verifyPayment = async (req, res) => {
  try {
    if (!isPayPalConfigured()) {
      return res.status(503).json({
        success: false,
        message: 'Payment service not configured.',
      });
    }

    const { orderId } = req.body;
    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: 'PayPal order ID is required.',
      });
    }

    const payment = await finalizePayPalOrder(orderId, {
      actorUserId: req.user.id,
      actorRole: req.user.role,
    });

    res.json({
      success: true,
      message: 'Payment verified successfully.',
      data: payment,
    });
  } catch (error) {
    console.error('Verify PayPal payment error:', error);
    const status = error.status || 500;
    res.status(status).json({
      success: false,
      message: error.message || 'Payment verification failed.',
      ...(process.env.NODE_ENV === 'development' && { error: error.message }),
    });
  }
};

const getPaymentHistory = async (req, res) => {
  try {
    const { page, limit, status, type } = req.query;
    const pagination = getPagination(page, limit, { maxLimit: 500 });

    const where = {};
    if (req.user.role !== 'ADMIN') {
      where.userId = req.user.id;
    }
    if (status) {
      where.status =
        status === 'pending' ? 'created' : String(status).toLowerCase();
    }
    if (type) where.type = type;
    else if (req.user.role === 'ADMIN') where.type = 'subscription';

    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        skip: pagination.skip,
        take: pagination.take,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
          subscription: {
            include: { plan: true },
          },
        },
      }),
      prisma.payment.count({ where }),
    ]);

    res.json({
      success: true,
      paypalMode: getPayPalMode(),
      ...formatPaginatedResponse(
        payments,
        total,
        pagination.page,
        pagination.limit,
      ),
    });
  } catch (error) {
    console.error('Get payment history error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch payment history.',
    });
  }
};

const getPaymentById = async (req, res) => {
  try {
    const { id } = req.params;

    const payment = await prisma.payment.findUnique({
      where: { id },
      include: {
        user: {
          select: { id: true, email: true, firstName: true, lastName: true },
        },
        subscription: {
          include: { plan: true },
        },
      },
    });

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: 'Payment not found.',
      });
    }

    if (req.user.role !== 'ADMIN' && payment.userId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Access denied.',
      });
    }

    res.json({ success: true, data: payment });
  } catch (error) {
    console.error('Get payment by ID error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch payment.',
    });
  }
};

const getPayPalStatus = async (_req, res) => {
  res.json({
    success: true,
    configured: isPayPalConfigured(),
  });
};

module.exports = {
  createOrder,
  verifyPayment,
  getPaymentHistory,
  getPaymentById,
  getPayPalStatus,
  finalizePayPalOrder,
  createPayPalOrderForSubscription,
  finishVerifiedPayment,
  expectedSubscriptionAmount,
};
