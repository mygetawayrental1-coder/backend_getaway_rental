const prisma = require('../config/database');
const { isPayPalConfigured, getPayPalMode } = require('../config/paypal');
const engine = require('./checkoutEngine.service');
let running = false;
async function recoverPayments() {
  if (running || !isPayPalConfigured()) return;
  running = true;
  try {
    const abandoned = await prisma.userSubscription.findMany({ where: { status: 'PENDING', checkoutAmountMinor: { not: null }, checkoutStartedAt: null, checkoutReviewReason: null, createdAt: { lt: new Date(Date.now() - 24 * 3600000) } }, take: 25, select: { id: true, userId: true } });
    for (const item of abandoned) await engine.expireUnstarted(item.id, item.userId).catch(() => {});
    const rows = await prisma.userSubscription.findMany({ where: { status: 'PENDING', checkoutMode: getPayPalMode(),
      checkoutReviewReason: null, checkoutStartedAt: { not: null }, checkoutNextCheckAt: { lte: new Date() } },
      orderBy: { checkoutNextCheckAt: 'asc' }, take: 20, include: { plan: true, coupon: true, payment: true } });
    for (const row of rows) {
      const next = new Date(Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(row.checkoutAttempts, 6)));
      // Claim by compare-and-swap; expired claim becomes eligible after process death.
      const claim = await prisma.userSubscription.updateMany({ where: { id: row.id, status: 'PENDING', checkoutNextCheckAt: row.checkoutNextCheckAt },
        data: { checkoutNextCheckAt: next, checkoutAttempts: { increment: 1 } } });
      if (!claim.count) continue;
      try { const payment = await engine.ensureOrder(row); await engine.finalize(payment.paypalOrderId); }
      catch (err) { if (err.status !== 409) console.warn('[payment-recovery]', row.id, err.status || err.code || 'retry'); }
    }
    const events = await prisma.payPalWebhookEvent.findMany({ where: { mode: getPayPalMode(), processedAt: null }, take: 20, orderBy: { createdAt: 'asc' } });
    for (const event of events) {
      try { await engine.finalize(event.orderId); await prisma.payPalWebhookEvent.update({ where: { id: event.id }, data: { processedAt: new Date() } }); }
      catch { /* Durable inbox: retain unresolved event. */ }
    }
  } catch (err) { console.warn('[payment-recovery] batch failed', err.code || 'retry'); }
  finally { running = false; }
}
function startPaymentRecovery() {
  if (process.env.PAYMENT_RECOVERY_ENABLED !== 'true' || process.env.NODE_ENV === 'test') return;
  const timer = setInterval(() => void recoverPayments(), 60000);
  timer.unref();
  void recoverPayments();
}
module.exports = { recoverPayments, startPaymentRecovery };
