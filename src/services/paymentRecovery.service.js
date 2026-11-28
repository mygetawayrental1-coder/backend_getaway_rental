const prisma = require('../config/database');
const { isPayPalConfigured } = require('../config/paypal');
const { finalizePayPalOrder } = require('../controllers/payment.controller');
let running = false;

async function recoverPayments() {
  if (running || !isPayPalConfigured()) return;
  running = true;
  try {
    const rows = await prisma.payment.findMany({
      where: { subscriptionId: { not: null }, OR: [
        { status: { in: ['created', 'failed'] }, subscription: { status: 'PENDING' } },
        { status: 'paid', subscription: { status: 'PENDING' } },
      ] },
      orderBy: { updatedAt: 'asc' }, take: 25,
      select: { id: true, paypalOrderId: true },
    });
    for (const row of rows) {
      try { await finalizePayPalOrder(row.paypalOrderId); }
      catch (err) { if (err.status !== 409) console.warn('[payment-recovery]', row.id, err.code || err.status || 'retry'); }
      finally { await prisma.payment.updateMany({ where: { id: row.id }, data: { updatedAt: new Date() } }).catch(() => {}); }
    }
  } catch (err) { console.warn('[payment-recovery] batch failed', err.code || 'retry'); }
  finally { running = false; }
}
function startPaymentRecovery() {
  if (process.env.PAYMENT_RECOVERY_ENABLED !== 'true') return;
  const timer = setInterval(() => void recoverPayments(), 60000);
  timer.unref();
  void recoverPayments();
}
module.exports = { recoverPayments, startPaymentRecovery };
