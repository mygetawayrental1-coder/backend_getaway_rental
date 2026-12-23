const prisma = require('../config/database');
const {
  isPayPalConfigured,
  getPayPalMode,
} = require('../config/paypal');
const { getPagination, formatPaginatedResponse } = require('../utils/helpers');

const engine = require('../services/checkoutEngine.service');
const { quoteMinor } = require('../services/checkoutPolicy');
const expectedSubscriptionAmount = sub => quoteMinor(sub.plan, sub.coupon?.isActive ? sub.coupon : null) / 100;
const createPayPalOrderForSubscription = ({ userId, subscriptionId, ...options }) => engine.createOrder(userId, subscriptionId, options);
const finalizePayPalOrder = (orderId, { actorUserId, actorRole } = {}) => engine.finalize(orderId, actorUserId, actorRole);
function fail(res, err) {
    const status = err.status || (['P2034','P2002'].includes(err.code) ? 409 : 503);
    return res.status(status).json({ success: false, message: err.status ? err.message : 'Payment status temporarily unavailable. Do not pay again.', ...(err.providerCode ? { code: err.providerCode } : {}) });
}
const createOrder = async (req, res) => {
    try { res.json({ success: true, data: await engine.createOrder(req.user.id, req.body.subscriptionId, req.body) }); }
    catch (err) { fail(res, err); }
};
const verifyPayment = async (req, res) => {
    try { res.json({ success: true, data: await engine.finalize(req.body.orderId, req.user.id, req.user.role) }); }
    catch (err) { fail(res, err); }
};
const getCheckout = async (req, res) => {
    try { const current = await engine.currentCheckout(req.user.id); if (current) await engine.expireCheckout(current.id,req.user.id); res.json({ success:true,data:engine.checkoutResponse(await engine.currentCheckout(req.user.id)) }); }
    catch (err) { fail(res, err); }
};
const cancelCheckout = async (req, res) => {
    try { res.json({ success: true, data: engine.checkoutResponse(await engine.cancelCheckout(req.user.id, req.params.id)) }); }
    catch (err) { fail(res, err); }
};
const adminResolveCheckout = async (req,res) => {
    try { res.json({success:true,data:engine.checkoutResponse(await engine.resolveLegacyCheckout(req.user.id,req.params.id,req.body))}); } catch(err){fail(res,err);}
};
const adminCheckouts = async (req, res) => {
    try {
        const rows = await prisma.userSubscription.findMany({ where: { OR: [{ status: 'PENDING' }, { checkoutReviewReason: { not: null } }] },
            take: 100, orderBy: { updatedAt: 'desc' }, include: { plan: true, coupon: true, payment: true, user:{select:{firstName:true,lastName:true,email:true}} } });
        res.json({ success: true, data: rows.map(s => ({ ...engine.checkoutResponse(s), userId: s.userId, ownerName:[s.user?.firstName,s.user?.lastName].filter(Boolean).join(" ")||s.user?.email||null, ownerEmail:s.user?.email||null, reason: s.checkoutReviewReason, attempts: s.checkoutAttempts, nextCheckAt: s.checkoutNextCheckAt })) });
    } catch (err) { fail(res, err); }
};

const getPaymentHistory = async (req, res) => {
  try {
    const { page, limit, status, type, search, from, to, planId } = req.query;
    const pagination = getPagination(page, limit, { maxLimit: 500 });
    const where = {};
    if (req.user.role !== 'ADMIN') where.userId = req.user.id;
    if (status) {
      const normalized = String(status).trim().toLowerCase();
      const map = { pending: 'created', created: 'created', paid: 'paid', completed: 'paid', failed: 'failed', payment_failed: 'failed', 'payment-failed': 'failed', refunded: 'refunded', reversed: 'reversed' };
      if (!map[normalized]) return res.status(400).json({ success: false, message: 'Invalid payment status filter.' });
      where.status = map[normalized];
    }
    if (type) where.type = type;
    else if (req.user.role === 'ADMIN') where.type = 'subscription';
    const dateFilter = {};
    if (from !== undefined && from !== '') {
      const d = new Date(from);
      if (!Number.isFinite(d.getTime())) return res.status(400).json({ success: false, message: 'Invalid from date.' });
      dateFilter.gte = d;
    }
    if (to !== undefined && to !== '') {
      const d = new Date(to);
      if (!Number.isFinite(d.getTime())) return res.status(400).json({ success: false, message: 'Invalid to date.' });
      // A bare date means the whole day.
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) d.setUTCDate(d.getUTCDate() + 1), dateFilter.lt = d;
      else dateFilter.lte = d;
    }
    if (Object.keys(dateFilter).length) where.createdAt = dateFilter;
    const and = [];
    if (planId) and.push({ subscription: { is: { planId: String(planId) } } });
    if (search && String(search).trim()) {
      const q = String(search).trim();
      and.push({ OR: [
        { id: { contains: q, mode: 'insensitive' } },
        { paypalOrderId: { contains: q, mode: 'insensitive' } },
        { paypalPaymentId: { contains: q, mode: 'insensitive' } },
        { user: { is: { OR: [
          { email: { contains: q, mode: 'insensitive' } },
          { firstName: { contains: q, mode: 'insensitive' } },
          { lastName: { contains: q, mode: 'insensitive' } },
        ] } } },
        { subscription: { is: { plan: { is: { name: { contains: q, mode: 'insensitive' } } } } } },
      ] });
    }
    if (and.length) where.AND = and;

    const [payments, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        skip: pagination.skip,
        take: pagination.take,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, email: true, firstName: true, lastName: true } },
          subscription: { include: { plan: true } },
        },
      }),
      prisma.payment.count({ where }),
    ]);
    const rows = payments.map(pay => ({
      ...pay,
      amountMinor: Math.round(pay.amount * 100),
      planId: pay.subscription?.planId || null,
      planName: pay.subscription?.checkoutPlanSnapshot?.name || pay.subscription?.plan?.name || null,
      plan: pay.subscription?.plan || null,
      userName: [pay.user?.firstName, pay.user?.lastName].filter(Boolean).join(' ') || pay.user?.email || null,
      userEmail: pay.user?.email || null,
      paymentFailed: pay.status === 'failed',
      payment_failed: pay.status === 'failed',
      subscriptionStatus: pay.subscription?.status || null,
      subscriptionStartDate: pay.subscription?.startDate || null,
      subscriptionEndDate: pay.subscription?.billingModel ? pay.subscription.endDate : null,
    }));

    res.json({
      success: true,
      paypalMode: getPayPalMode(),
      ...formatPaginatedResponse(rows, total, pagination.page, pagination.limit),
    });
  } catch (error) {
    console.error('Get payment history error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch payment history.' });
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

const adminPaymentEvents=async(req,res)=>{
  try{
    const pagination=getPagination(req.query.page,req.query.limit,{maxLimit:100});
    const where={mode:getPayPalMode(),processedAt:null};
    const [rows,total]=await Promise.all([prisma.payPalWebhookEvent.findMany({where,skip:pagination.skip,take:pagination.take,orderBy:[{attempts:'desc'},{createdAt:'asc'}]}),prisma.payPalWebhookEvent.count({where})]);
    return res.json({success:true,...formatPaginatedResponse(rows,total,pagination.page,pagination.limit)});
  }catch(e){return fail(res,e);}
};
const financialReviews=async(req,res)=>{try{res.json({success:true,data:await require('../services/financialReconciliation.service').list(req.user.id)});}catch(e){fail(res,e);}};
const resolveFinancialReview=async(req,res)=>{try{res.json({success:true,data:await require('../services/financialReconciliation.service').resolve(req.user.id,req.params.kind,req.params.id,req.body)});}catch(e){fail(res,e);}};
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
  getPayPalStatus,adminPaymentEvents,financialReviews,resolveFinancialReview,
  finalizePayPalOrder,
  createPayPalOrderForSubscription,
  getCheckout,
  cancelCheckout,
  adminCheckouts,
  adminResolveCheckout,
  expectedSubscriptionAmount,
};

